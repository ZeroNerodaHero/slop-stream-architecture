import { type KeyboardEvent, useEffect, useState } from 'react';
import { RiArrowDownSLine, RiPauseFill } from '@remixicon/react';

import { Button } from '@/shared-components/Button';
import { Tooltip } from '@/shared-components/Tooltip';
import { cn } from '@/utils/cn';

const SMOOTH_SCREENS = 1.5;

export const MOBILE_BOTTOM_PX = 48;
const SHOW_GAP_PX = 80;
const SHOW_MS = 150;
const COUNT_CAP = 99;

const FLOAT =
  'absolute bottom-3 right-3 h-9 w-9 p-0 text-textSecondary transition-[opacity,transform,color,background-color,border-color] duration-150 ease-out before:absolute before:-inset-[5px] before:content-[""] motion-reduce:transition-none';

const PILL =
  'absolute -right-1.5 -top-1.5 flex h-4 min-w-4 items-center justify-center rounded-control bg-primaryBlue px-1 text-[10px] font-semibold leading-none text-background';

const BAR =
  'absolute inset-x-0 bottom-0 flex h-7 w-full items-center gap-2 rounded-none border-t bg-backgroundTertiary px-3 text-left text-xs font-semibold transition-[opacity,transform,visibility,color,border-color] duration-150 ease-out focus-visible:bg-backgroundSecondary focus-visible:outline-none motion-reduce:transition-none';

const KEY = 'shrink-0 rounded-control border border-primaryStroke bg-backgroundSecondary px-1.5 font-sans text-[10px] font-semibold leading-4 text-textTertiary';

const stillMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

export const smoothOnPhone = () => !stillMotion();

export function useSettledPause(paused: boolean, gap: () => number | null, on: boolean): boolean {
  const [seen, setSeen] = useState(paused);
  const [ready, setReady] = useState(false);
  if (seen !== paused) {
    setSeen(paused);
    setReady(false);
  }
  useEffect(() => {
    if (!on || !paused) return;
    const check = () => {
      const left = gap();
      setReady(left === null || left >= SHOW_GAP_PX);
    };
    const timer = setInterval(check, SHOW_MS);
    return () => clearInterval(timer);
  }, [on, paused, gap]);
  return on ? paused && ready : paused;
}

export function ChatLatestButton({ id, shown, count, onResume }: { id: string; shown: boolean; count: number; onResume: () => void }) {
  return (
    <>
      <Tooltip content="jump to latest">
        <Button
          id={id}
          aria-label="jump to latest"
          data-paused={shown || undefined}
          data-count={count}
          data-float=""
          tabIndex={shown ? 0 : -1}
          onClick={onResume}
          className={cn(FLOAT, !shown && 'pointer-events-none invisible scale-90 opacity-0')}
        >
          <RiArrowDownSLine aria-hidden size={16} className="shrink-0" />
          {count > 0 && (
            <span aria-hidden className={PILL}>
              {count > COUNT_CAP ? `${COUNT_CAP}+` : count}
            </span>
          )}
        </Button>
      </Tooltip>
      <span aria-live="polite" className="sr-only">
        {count > 0 ? `${count} new ${count === 1 ? 'message' : 'messages'}` : ''}
      </span>
    </>
  );
}

export const smoothResume = (el: HTMLElement | null) => !!el && !stillMotion() && el.scrollHeight - el.scrollTop - el.clientHeight <= el.clientHeight * SMOOTH_SCREENS;

export function isEndKey(e: KeyboardEvent) {
  if (e.key !== 'End' || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return false;
  const target = e.target;
  return !(target instanceof HTMLElement && (target.isContentEditable || !!target.closest('input, textarea')));
}

export function ChatPausedBar({ id, paused, count, onResume, className }: { id: string; paused: boolean; count: number; onResume: () => void; className?: string }) {
  const fresh = count > 0;
  return (
    <Tooltip content="jump to latest · end">
      <button
        id={id}
        type="button"
        data-paused={paused || undefined}
        data-count={count}
        tabIndex={paused ? 0 : -1}
        onClick={onResume}
        onKeyDown={(e) => {
          if (!isEndKey(e)) return;
          e.preventDefault();
          onResume();
        }}
        className={cn(
          BAR,
          fresh
            ? 'border-primaryBlue text-primaryBlue hover:text-primaryBlueHover'
            : 'border-primaryStroke text-textTertiary hover:text-textSecondary focus-visible:text-textPrimary',
          !paused && 'pointer-events-none invisible translate-y-1 opacity-0',
          className
        )}
      >
        <span aria-live="polite" className="flex min-w-0 flex-1 items-center gap-1.5 truncate">
          {fresh ? (
            <>
              <span aria-hidden>↓</span>
              {count} new {count === 1 ? 'message' : 'messages'}
            </>
          ) : (
            <>
              <RiPauseFill aria-hidden className="h-3 w-3 shrink-0" />
              chat paused · scrolled up
            </>
          )}
        </span>
        <kbd aria-hidden className={KEY}>
          end
        </kbd>
      </button>
    </Tooltip>
  );
}
