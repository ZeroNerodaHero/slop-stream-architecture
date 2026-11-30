import type { KeyboardEvent } from 'react';
import { RiPauseFill } from '@remixicon/react';

import { Tooltip } from '@/shared-components/Tooltip';
import { cn } from '@/utils/cn';

const SMOOTH_SCREENS = 1.5;

const BAR =
  'absolute inset-x-0 bottom-0 flex h-7 w-full items-center gap-2 rounded-none border-t bg-backgroundTertiary px-3 text-left text-xs font-semibold transition-[opacity,transform,visibility,color,border-color] duration-150 ease-out focus-visible:bg-backgroundSecondary focus-visible:outline-none motion-reduce:transition-none';

const KEY = 'shrink-0 rounded-control border border-primaryStroke bg-backgroundSecondary px-1.5 font-sans text-[10px] font-semibold leading-4 text-textTertiary';

export const smoothResume = (el: HTMLElement | null) =>
  !!el && !window.matchMedia('(prefers-reduced-motion: reduce)').matches && el.scrollHeight - el.scrollTop - el.clientHeight <= el.clientHeight * SMOOTH_SCREENS;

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
