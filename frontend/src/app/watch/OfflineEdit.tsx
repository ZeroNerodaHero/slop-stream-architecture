import { RiImageEditLine } from '@remixicon/react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { api, messageOf } from '@/infra/api';
import { chars } from '@/infra/atoms/chat-atoms';
import { cropPicture } from '@/infra/atoms/crop-atoms';
import { offlineAtom, offlineNoteAtom } from '@/infra/atoms/watch-atoms';
import { MAX_OFFLINE_NOTE_CHARS, offlineDirty, type PictureChange, pictureAfter, previewPictureUrl, saveOfflineScreen } from '@/infra/offline-edit';
import { OFFLINE_PICTURE } from '@/infra/picture';
import { store } from '@/infra/store';
import { useUpload } from '@/infra/upload';
import { BlurredPicture } from '@/shared-components/BlurredPicture';
import { Button } from '@/shared-components/Button';
import { INPUT } from '@/shared-components/input';
import { UploadProgress } from '@/shared-components/UploadProgress';
import { useStackedWindow } from '@/shared-components/useStackedWindow';
import { Tooltip } from '@/shared-components/Tooltip';
import { SECTION_TITLE } from '@/shared-components/user-modal/parts';
import { cn } from '@/utils/cn';

export function OfflineEdit({
  name,
  avatar,
  offline,
  thumb,
  note,
  className
}: {
  name: string;
  avatar: number | null;
  offline: number | null;
  thumb: number | undefined;
  note: string;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const [change, setChange] = useState<PictureChange>({ kind: 'keep' });
  const [draft, setDraft] = useState(note);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [preview, setPreview] = useState<string | null>(null);
  const [broken, setBroken] = useState<string | null>(null);
  const button = useRef<HTMLButtonElement | null>(null);
  const panel = useRef<HTMLDivElement | null>(null);
  const file = useRef<HTMLInputElement | null>(null);
  const picking = useRef(false);
  const url = useRef<string | null>(null);
  const up = useUpload();
  useStackedWindow(panel, 'offline-edit', open);

  const before = { offline, note };
  const previewUrl = previewPictureUrl(api, name, offline, thumb, change, preview);
  const shownPicture = previewUrl !== broken ? previewUrl : null;
  const hasPicture = pictureAfter(before, change);
  const left = MAX_OFFLINE_NOTE_CHARS - chars(draft.trim());
  const dirty = offlineDirty(before, change, draft);

  useEffect(
    () => () => {
      if (url.current) URL.revokeObjectURL(url.current);
    },
    []
  );

  function close() {
    setOpen(false);
    button.current?.focus();
  }

  function toggle() {
    if (open) {
      close();
      return;
    }
    setChange({ kind: 'keep' });
    setDraft(note);
    setError('');
    up.clear();
    setOpen(true);
  }

  useLayoutEffect(() => {
    const el = panel.current;
    if (!open || !el) return;
    const place = () => {
      const a = button.current?.getBoundingClientRect();
      if (!a) return;
      const w = el.offsetWidth;
      const h = el.offsetHeight;
      const room = document.documentElement.clientHeight - 4;
      el.style.left = `${Math.max(4, Math.min(a.right - w, document.documentElement.clientWidth - w - 4))}px`;
      el.style.top = `${a.bottom + 6 + h <= room ? a.bottom + 6 : Math.max(4, Math.min(a.top - 6 - h, room - h))}px`;
    };
    place();
    el.querySelector<HTMLElement>('button, input')?.focus();
    const watcher = new ResizeObserver(place);
    watcher.observe(el);
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    const outside = (e: PointerEvent) => {
      if (picking.current) return;
      if (e.target instanceof Node && (panel.current?.contains(e.target) || button.current?.contains(e.target))) return;
      setOpen(false);
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || picking.current) return;
      e.preventDefault();
      close();
    };
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('keydown', escape);
    return () => {
      watcher.disconnect();
      window.removeEventListener('scroll', place, true);
      window.removeEventListener('resize', place);
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('keydown', escape);
    };
  }, [open]);

  async function pick(picked: File) {
    picking.current = true;
    try {
      const jpeg = await cropPicture(picked, OFFLINE_PICTURE);
      if (jpeg) {
        up.clear();
        if (url.current) URL.revokeObjectURL(url.current);
        url.current = URL.createObjectURL(jpeg);
        setPreview(url.current);
        setChange({ kind: 'set', picture: jpeg });
        setError('');
      }
    } finally {
      setTimeout(() => {
        picking.current = false;
      }, 0);
    }
  }

  async function save() {
    if (busy || !dirty) return;
    setBusy(true);
    setError('');
    const result =
      change.kind === 'set'
        ? await up.run(change.picture, async (onProgress) => {
            const out = await saveOfflineScreen(api, name, before, change, draft, messageOf, onProgress);
            if (out.pictureError !== undefined) throw new Error(out.pictureError);
            return out;
          })
        : await saveOfflineScreen(api, name, before, change, draft, messageOf);
    setBusy(false);
    if (!result) return;
    store.set(offlineAtom, result.screen.offline);
    store.set(offlineNoteAtom, result.screen.note);
    if (result.error) {
      setError(result.error);
      if (result.screen.offline !== offline) setChange({ kind: 'keep' });
      return;
    }
    setChange({ kind: 'keep' });
    setDraft(result.screen.note);
  }

  return (
    <>
      <div className={cn('absolute right-2 top-2', className)}>
        <Tooltip content="edit offline screen">
          <button
            ref={button}
            id="offline-edit"
            type="button"
            aria-label="edit offline screen"
            aria-haspopup="dialog"
            aria-expanded={open}
            aria-controls={open ? 'offline-edit-panel' : undefined}
            onClick={toggle}
            className={cn(
              'inline-flex size-8 items-center justify-center rounded-control border border-white/15 bg-black/70 text-white opacity-0 transition-[opacity,transform] duration-150 active:scale-[0.97] motion-reduce:active:scale-100',
              'focus-visible:opacity-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primaryBlue',
              'group-hover/offline:opacity-100 group-focus-within/offline:opacity-100 max-md:opacity-100 [@media(hover:none)]:opacity-100',
              open && 'opacity-100'
            )}
          >
            <RiImageEditLine aria-hidden size={14} />
          </button>
        </Tooltip>
      </div>
      {open &&
        createPortal(
          <div
            ref={panel}
            id="offline-edit-panel"
            role="dialog"
            aria-label="offline screen"
            className="fixed left-0 top-0 flex w-80 max-w-[calc(100vw-8px)] flex-col gap-4 rounded-panel border border-primaryStroke bg-backgroundSecondary p-3 text-sm text-textPrimary"
          >
            <section className="flex flex-col gap-2">
              <h3 className={SECTION_TITLE}>thumbnail</h3>
              <div id="offline-edit-preview" className="relative aspect-video w-full overflow-hidden rounded-card border border-primaryStroke bg-black">
                <UploadProgress kind="bucket" state={up.state} onRetry={() => file.current?.click()} className="absolute inset-0">
                  {shownPicture ? (
                    <img src={shownPicture} alt="" draggable={false} className="absolute inset-0 h-full w-full object-cover" onError={() => setBroken(shownPicture)} />
                  ) : (
                    <BlurredPicture name={name} version={avatar} strong />
                  )}
                </UploadProgress>
              </div>
              <div className="flex justify-between gap-1.5">
                <Button id="offline-edit-upload" size="sm" disabled={busy} onClick={() => file.current?.click()}>
                  upload
                </Button>
                {hasPicture && (
                  <Button
                    id="offline-edit-remove"
                    size="sm"
                    variant="outline-danger"
                    disabled={busy}
                    onClick={() => {
                      up.clear();
                      setChange({ kind: 'remove' });
                      setError('');
                    }}
                  >
                    remove
                  </Button>
                )}
                <input
                  ref={file}
                  id="offline-edit-file"
                  type="file"
                  accept="image/*"
                  tabIndex={-1}
                  aria-hidden
                  className="hidden"
                  onChange={(e) => {
                    const picked = e.target.files?.[0];
                    e.target.value = '';
                    if (picked) void pick(picked);
                  }}
                />
              </div>
            </section>
            <section className="flex flex-col gap-2">
              <label htmlFor="offline-edit-note" className={SECTION_TITLE}>
                offline note
              </label>
              <div className="relative">
                <input
                  id="offline-edit-note"
                  value={draft}
                  onChange={(e) => {
                    setDraft(e.target.value);
                    if (error) setError('');
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void save();
                  }}
                  placeholder="note"
                  maxLength={MAX_OFFLINE_NOTE_CHARS}
                  autoComplete="off"
                  aria-describedby="offline-edit-count"
                  className={cn(INPUT, 'pr-11')}
                />
                <span
                  id="offline-edit-count"
                  className={cn('pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-xs tabular-nums text-textTertiary', left < 10 && 'text-decrease')}
                >
                  {left}
                </span>
              </div>
            </section>
            <footer className="flex items-center justify-end gap-3">
              <span id="offline-edit-status" aria-live="polite" className="mr-auto inline-flex min-w-0 text-[13px] font-medium">
                {error && <span className="text-decrease">{error}</span>}
              </span>
              <Button id="offline-edit-save" size="sm" variant="primary" disabled={busy || !dirty} onClick={() => void save()}>
                save
              </Button>
            </footer>
          </div>,
          document.body
        )}
    </>
  );
}
