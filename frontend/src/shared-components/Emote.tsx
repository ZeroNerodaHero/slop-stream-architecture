import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { emoteSrc, type Emote as EmoteInfo } from '@/infra/emotes';
import { EMOTE_TIP, EmoteCard } from '@/shared-components/EmoteCard';
import { TIP_CARD, Tooltip } from '@/shared-components/Tooltip';
import { cn } from '@/utils/cn';

const INLINE = 'h-[1.375em] w-[1.375em] align-[-0.35em]';
const JUMBO = 'h-[3em] w-[3em] align-top';
const SHEET = 'fixed bottom-[calc(env(safe-area-inset-bottom)+8px)] left-1/2 z-[60] w-[min(320px,calc(100vw-16px))] -translate-x-1/2 p-0 text-sm font-normal';

export function Emote({
  id,
  name,
  info,
  jumbo = false,
  className
}: {
  id: string;
  name: string;
  info: EmoteInfo | null | undefined;
  jumbo?: boolean;
  className?: string;
}) {
  const [broken, setBroken] = useState(false);
  const [sheet, setSheet] = useState<HTMLElement | null>(null);
  const pinned = sheet !== null;
  const self = useRef<HTMLImageElement | null>(null);
  const shown = info?.name ?? name;
  useEffect(() => {
    if (!pinned) return;
    const away = (e: PointerEvent) => {
      if (e.target instanceof Element && (e.target === self.current || e.target.closest('[data-emote-sheet]'))) return;
      setSheet(null);
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSheet(null);
    };
    document.addEventListener('pointerdown', away, true);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', away, true);
      document.removeEventListener('keydown', escape);
    };
  }, [pinned]);
  if (info === null || broken) return <>{`:${name}:`}</>;
  return (
    <>
      <Tooltip beside at="top" content={<EmoteCard id={id} name={name} info={info} link />} className={EMOTE_TIP}>
        <span className={cn('inline-flex items-center justify-center', jumbo ? JUMBO : INLINE, className)}>
          <img
            ref={self}
            onPointerUp={(e) => {
              const at = e.currentTarget.closest<HTMLElement>('dialog:modal') ?? document.body;
              if (e.pointerType === 'touch') setSheet((was) => (was ? null : at));
            }}
            src={emoteSrc(id)}
            alt={`:${shown}:`}
            data-emote={id}
            draggable={false}
            loading="lazy"
            decoding="async"
            onError={() => setBroken(true)}
            className="h-auto max-h-full w-auto max-w-full rounded-emote"
          />
        </span>
      </Tooltip>
      {sheet &&
        createPortal(
          <div
            role="dialog"
            aria-label={`:${shown}:`}
            data-emote-sheet
            onClick={(e) => {
              if (e.target instanceof Element && e.target.closest('a')) setSheet(null);
            }}
            className={cn(TIP_CARD, SHEET)}
          >
            <EmoteCard id={id} name={name} info={info} link phone />
          </div>,
          sheet
        )}
    </>
  );
}
