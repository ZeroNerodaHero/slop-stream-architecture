export type SealedOpen = { state: 'ok'; url: string; sensitive: boolean } | { state: 'bad' | 'removed' };

type Held = { open: Promise<SealedOpen>; got: SealedOpen | null; n: number };

const held = new Map<string, Held>();

export const sealedUrl = (id: string): string | null => {
  const got = held.get(id)?.got;
  return got?.state === 'ok' ? got.url : null;
};

export const sealedSensitive = (id: string): boolean => {
  const got = held.get(id)?.got;
  return got?.state === 'ok' && got.sensitive;
};

export const isBlobUrl = (src: string) => src.startsWith('blob:');

export function holdSealed(id: string, open: () => Promise<SealedOpen>): Promise<SealedOpen> {
  let h = held.get(id);
  if (!h) {
    const fresh: Held = { open: Promise.resolve({ state: 'bad' }), got: null, n: 0 };
    fresh.open = open()
      .catch((): SealedOpen => ({ state: 'bad' }))
      .then((got) => {
        if (held.get(id) !== fresh) {
          if (got.state === 'ok') URL.revokeObjectURL(got.url);
        } else fresh.got = got;
        return got;
      });
    h = fresh;
    held.set(id, h);
  }
  h.n += 1;
  return h.open;
}

export function dropSealed(id: string) {
  const h = held.get(id);
  if (!h) return;
  h.n -= 1;
  if (h.n > 0) return;
  held.delete(id);
  if (h.got?.state === 'ok') URL.revokeObjectURL(h.got.url);
}
