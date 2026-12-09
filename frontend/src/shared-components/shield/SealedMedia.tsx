import { type ReactNode, useEffect, useState } from 'react';

import { dropSealed, holdSealed } from '@/infra/sealed-urls';
import { MEDIA_BAD, MEDIA_REMOVED, PLACEHOLDER } from '@/infra/shield/dm-logic';
import type { SealedMedia as Media } from '@/infra/shield/inner';
import { cn } from '@/utils/cn';

type State = 'pending' | 'ok' | 'bad' | 'removed';

const NOTE = 'mt-1 inline-flex items-center bg-backgroundTertiary px-2 py-1 text-xs italic text-textSecondary';

export function SealedMedia({ media, ids, fallback, className, children }: { media?: Media; ids: string[]; fallback?: ReactNode; className?: string; children: ReactNode }) {
  const want = media ? ids.filter((id) => media.parts[id]) : [];
  const key = want.join(',');
  const [got, setGot] = useState<{ key: string; state: State } | null>(null);

  useEffect(() => {
    if (!media || !key) return;
    const held = key.split(',');
    let live = true;
    const opens = held.map((id) =>
      holdSealed(id, () => import('@/infra/shield/media').then((m) => m.openPart(media.parts[id]!, media.place, media.from)))
    );
    void Promise.all(opens).then((all) => {
      if (!live) return;
      const state: State = all.every((o) => o.state === 'ok') ? 'ok' : all.some((o) => o.state === 'removed') ? 'removed' : 'bad';
      setGot({ key, state });
    });
    return () => {
      live = false;
      for (const id of held) dropSealed(id);
    };
  }, [key, media?.place, media?.from]);

  if (!media || !key) return children;
  const state = got?.key === key ? got.state : 'pending';
  if (state === 'ok') return children;
  if (state !== 'pending' && fallback !== undefined) return fallback;
  const words = state === 'pending' ? PLACEHOLDER.pending : state === 'removed' ? MEDIA_REMOVED : MEDIA_BAD;
  return (
    <span data-sealed-media={state} className={cn(NOTE, className)}>
      {words}
    </span>
  );
}
