import { useAtomValue } from 'jotai';
import { useLayoutEffect, useRef, useState, type CSSProperties } from 'react';

import { chatStyleAtom, type ChatStyle } from '@/infra/atoms/settings-atoms';
import { BONE, Skeleton } from '@/shared-components/Skeleton';
import { cn } from '@/utils/cn';

const RUNS = [1, 2, 1, 3, 1, 1, 2, 1, 2];
const TEXT = ['w-24', 'w-40', 'w-16', 'w-48', 'w-28', 'w-36', 'w-20', 'w-44', 'w-32', 'w-14'];
const NAME = ['w-10', 'w-14', 'w-12', 'w-16', 'w-9'];
const INNER = 'block rounded-control bg-textTertiary/20';
const MIN_ROWS = 6;

interface Row {
  i: number;
  lead: boolean;
  last: boolean;
  two: boolean;
}

function useRowCount(pitch: number) {
  const ref = useRef<HTMLDivElement>(null);
  const [count, setCount] = useState(MIN_ROWS);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const fit = () => setCount(Math.max(MIN_ROWS, Math.ceil(el.clientHeight / pitch) + 1));
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, [pitch]);
  return [ref, count] as const;
}

function buildRows(count: number): Row[] {
  const rows: Row[] = [];
  let k = 0;
  for (let r = 0; rows.length < count; r++) {
    const run = RUNS[r % RUNS.length] ?? 1;
    for (let j = 0; j < run && rows.length < count; j++, k++) rows.push({ i: k, lead: j === 0, last: j === run - 1, two: k % 7 === 4 });
  }
  return rows;
}

function B({ className, style }: { className?: string; style?: CSSProperties }) {
  return <span aria-hidden style={style} className={cn('block', BONE, className)} />;
}

function SkeletonRow({ shape, i, lead, last, two }: Row & { shape: ChatStyle }) {
  const text = TEXT[i % TEXT.length];
  const name = NAME[i % NAME.length];
  const delay: CSSProperties = { animationDelay: `${(i % 6) * 120}ms` };
  if (shape === 'bubbles')
    return (
      <div className={cn('flex shrink-0 items-end gap-2', lead && 'mt-1')}>
        <span className="w-7 shrink-0">{last && <B style={delay} className="h-7 w-7 rounded-avatar" />}</span>
        <span
          aria-hidden
          style={delay}
          className={cn(
            'flex animate-pulse flex-col gap-1.5 rounded-bubble border border-primaryStroke bg-backgroundTertiary px-2.5 py-2 motion-reduce:animate-none bubble:border-0',
            !lead && 'rounded-tl-bubble-join',
            !last && 'rounded-bl-bubble-join'
          )}
        >
          {lead && <span className={cn(INNER, 'h-2.5', name)} />}
          <span className={cn(INNER, 'h-2.5', text)} />
          {two && <span className={cn(INNER, 'h-2.5 w-20')} />}
        </span>
      </div>
    );
  if (shape === 'blocks')
    return (
      <div className={cn('flex shrink-0 gap-2.5', lead ? 'mt-2' : 'pl-[42px]')}>
        {lead && <B style={delay} className="h-8 w-8 shrink-0 rounded-avatar" />}
        <div className="flex min-w-0 flex-1 flex-col gap-2 py-0.5">
          {lead && (
            <span className="flex items-center gap-2">
              <B style={delay} className={cn('h-3', name)} />
              <B style={delay} className="h-2.5 w-7 opacity-60" />
            </span>
          )}
          <B style={delay} className={cn('h-3', text)} />
          {two && <B style={delay} className="h-3 w-24" />}
        </div>
      </div>
    );
  return (
    <div className="flex shrink-0 flex-col gap-1 py-[3px]">
      <div className="flex h-[17px] items-center gap-2">
        <B style={delay} className="h-2.5 w-7 shrink-0 opacity-60" />
        <B style={delay} className="h-3.5 w-3.5 shrink-0 rounded-avatar" />
        <B style={delay} className={cn('h-3 shrink-0', name)} />
        <B style={delay} className={cn('h-3', text)} />
      </div>
      {two && <B style={delay} className="ml-[76px] h-3 w-28" />}
    </div>
  );
}

export function ChatSkeleton({ shape: forced, className }: { shape?: ChatStyle; className?: string }) {
  const chosen = useAtomValue(chatStyleAtom);
  const shape = forced ?? chosen;
  const [ref, count] = useRowCount(shape === 'log' ? 23 : 34);
  const rows = buildRows(count);
  return (
    <Skeleton id="chat-loading" label="loading the chat" className={cn('h-full min-h-0 flex-1 overflow-hidden', className)}>
      <div
        ref={ref}
        data-chat-skeleton={shape}
        className={cn('flex h-full flex-col justify-end overflow-hidden', shape === 'bubbles' ? 'gap-0.5' : shape === 'blocks' ? 'gap-1' : 'gap-0')}
      >
        {rows.map((r) => (
          <SkeletonRow key={r.i} shape={shape} {...r} />
        ))}
      </div>
    </Skeleton>
  );
}
