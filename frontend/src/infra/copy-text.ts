export interface CopyPlace {
  clipboard?: Pick<Clipboard, 'writeText'> | null;
  document?: Document | null;
}

function here(): CopyPlace {
  return {
    clipboard: typeof navigator === 'undefined' ? null : navigator.clipboard,
    document: typeof document === 'undefined' ? null : document
  };
}

export function copyByCommand(text: string, doc: Document | null | undefined): boolean {
  if (!doc?.body) return false;
  const area = doc.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.setAttribute('aria-hidden', 'true');
  area.style.position = 'fixed';
  area.style.top = '0';
  area.style.left = '0';
  area.style.width = '1px';
  area.style.height = '1px';
  area.style.opacity = '0';
  area.style.pointerEvents = 'none';
  const back = doc.activeElement as HTMLElement | null;
  doc.body.appendChild(area);
  let ok = false;
  try {
    area.focus({ preventScroll: true });
    area.select();
    area.setSelectionRange(0, text.length);
    ok = doc.execCommand('copy');
  } catch {
    ok = false;
  }
  area.remove();
  back?.focus?.({ preventScroll: true });
  return ok;
}

export function copyText(text: string, place: CopyPlace = here()): Promise<boolean> {
  const write = place.clipboard?.writeText;
  if (!write) return Promise.resolve(copyByCommand(text, place.document));
  let sent: Promise<void>;
  try {
    sent = write.call(place.clipboard, text);
  } catch {
    return Promise.resolve(copyByCommand(text, place.document));
  }
  return Promise.resolve(sent).then(
    () => true,
    () => copyByCommand(text, place.document)
  );
}
