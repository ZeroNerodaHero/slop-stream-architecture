import {
  RiAddLine,
  RiBarChart2Line,
  RiCalendarLine,
  RiCheckboxBlankLine,
  RiDoubleQuotesL,
  RiEyeOffLine,
  RiGalleryView2,
  RiGroupLine,
  RiHeading,
  RiImageLine,
  RiMusic2Line,
  RiSeparator,
  RiStackLine,
  RiText,
  RiVideoLine
} from '@remixicon/react';
import { type CSSProperties, type KeyboardEvent, memo, type PointerEvent, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { BLOCK_KINDS, type BlockKind, kindWord, LEGACY_COLS, type Rect } from '@/infra/about-blocks';
import { Tooltip } from '@/shared-components/Tooltip';
import { cn } from '@/utils/cn';

export const KIND_ICON: Record<BlockKind, ReactNode> = {
  heading: <RiHeading size={14} aria-hidden />,
  text: <RiText size={14} aria-hidden />,
  panel: <RiStackLine size={14} aria-hidden />,
  image: <RiImageLine size={14} aria-hidden />,
  gallery: <RiGalleryView2 size={14} aria-hidden />,
  buttons: <RiCheckboxBlankLine size={14} aria-hidden />,
  socials: <RiGroupLine size={14} aria-hidden />,
  schedule: <RiCalendarLine size={14} aria-hidden />,
  clip: <RiVideoLine size={14} aria-hidden />,
  sound: <RiMusic2Line size={14} aria-hidden />,
  stats: <RiBarChart2Line size={14} aria-hidden />,
  quote: <RiDoubleQuotesL size={14} aria-hidden />,
  divider: <RiSeparator size={14} aria-hidden />
};

const PICK_COLS = 7;
const MARGIN = 8;

export function area(r: Rect): CSSProperties {
  return { gridColumn: `${r.col} / span ${r.w}`, gridRow: `${r.row} / span ${r.h}` };
}

export function spareFade(row: number, base: number, cols: number): number {
  return row <= base ? 1 : Math.max(0.1, 0.5 - ((0.09 * LEGACY_COLS) / cols) * (row - base - 1));
}

const Marker = memo(function Marker({
  col,
  row,
  fade,
  home,
  tint,
  quiet,
  onPointerDown,
  onKeyDown,
  onFocus
}: {
  col: number;
  row: number;
  fade: number;
  home: boolean;
  tint: 'ok' | 'bad' | null;
  quiet: boolean;
  onPointerDown: (e: PointerEvent<HTMLButtonElement>, col: number, row: number) => void;
  onKeyDown: (e: KeyboardEvent<HTMLButtonElement>, col: number, row: number) => void;
  onFocus: (col: number, row: number) => void;
}) {
  return (
    <button
      type="button"
      data-cell={`${col}:${row}`}
      tabIndex={home ? 0 : -1}
      aria-label={`add block, column ${col} row ${row}`}
      onPointerDown={(e) => onPointerDown(e, col, row)}
      onKeyDown={(e) => onKeyDown(e, col, row)}
      onFocus={() => onFocus(col, row)}
      style={{ gridColumn: col, gridRow: row, '--fade': fade } as CSSProperties}
      className="group relative min-w-0 cursor-pointer rounded-cell border border-transparent opacity-[var(--fade)] transition-opacity duration-300 ease-out hover:opacity-100 focus-visible:border-transparent focus-visible:opacity-100 focus-visible:outline-none"
    >
      <span
        aria-hidden
        className={cn(
          'absolute inset-0 rounded-cell border transition-[inset,background-color,border-color] duration-[140ms] ease-out',
          tint === 'bad'
            ? 'border-transparent bg-decrease/[0.16] bubble:inset-[calc(50%_-_min(17%,7px))] bubble:bg-decrease'
            : tint === 'ok'
              ? 'border-transparent bg-primaryBlue/[0.14] bubble:inset-[calc(50%_-_min(17%,7px))] bubble:bg-primaryBlue'
              : 'border-transparent bg-textPrimary/[0.055] bubble:inset-[calc(50%_-_min(12%,5px))] bubble:bg-secondaryStroke',
          !quiet &&
            'group-hover:!inset-0 group-hover:border-primaryBlue group-hover:bg-primaryBlue/10 group-focus-visible:!inset-0 group-focus-visible:border-primaryBlue group-focus-visible:bg-primaryBlue/10 bubble:group-hover:bg-primaryBlue/10 bubble:group-focus-visible:bg-primaryBlue/10'
        )}
      />
      {!quiet && (
        <RiAddLine
          size={18}
          aria-hidden
          className="pointer-events-none absolute inset-0 m-auto size-[min(18px,60%)] text-primaryBlue opacity-0 transition-opacity duration-[140ms] ease-out group-hover:opacity-100 group-focus-visible:opacity-100"
        />
      )}
    </button>
  );
});

export const MarkerRow = memo(function MarkerRow({
  row,
  free,
  fade,
  home,
  footFrom,
  footTo,
  footBad,
  quiet,
  onPointerDown,
  onKeyDown,
  onFocus
}: {
  row: number;
  free: string;
  fade: number;
  home: number;
  footFrom: number;
  footTo: number;
  footBad: boolean;
  quiet: boolean;
  onPointerDown: (e: PointerEvent<HTMLButtonElement>, col: number, row: number) => void;
  onKeyDown: (e: KeyboardEvent<HTMLButtonElement>, col: number, row: number) => void;
  onFocus: (col: number, row: number) => void;
}) {
  if (!free) return null;
  return free
    .split(' ')
    .map(Number)
    .map((col) => (
      <Marker
        key={`${col}:${row}`}
        col={col}
        row={row}
        fade={fade}
        home={col === home}
        tint={col >= footFrom && col < footTo ? (footBad ? 'bad' : 'ok') : null}
        quiet={quiet}
        onPointerDown={onPointerDown}
        onKeyDown={onKeyDown}
        onFocus={onFocus}
      />
    ));
});

export function Footprint({ rect, bad }: { rect: Rect; bad: boolean }) {
  return (
    <div
      aria-hidden
      id="about-footprint"
      data-bad={bad || undefined}
      style={area(rect)}
      className={cn(
        'pointer-events-none relative rounded-card border-[1.5px] border-dashed',
        bad ? 'border-decrease bg-decrease/[0.16]' : 'border-primaryBlue bg-primaryBlue/[0.07]'
      )}
    />
  );
}

export function SpareLine({ row }: { row: number }) {
  return (
    <div id="about-spare-line" style={{ gridColumn: '1 / -1', gridRow: row }} className="pointer-events-none relative">
      <div aria-hidden className="absolute inset-x-0 -top-[4.5px] border-t border-dashed border-secondaryStroke" />
      <Tooltip content="hidden on page">
        <span role="img" aria-label="hidden on page" className="pointer-events-auto absolute -top-[11px] right-0 flex bg-background px-0.5 text-textTertiary">
          <RiEyeOffLine size={14} aria-hidden />
        </span>
      </Tooltip>
    </div>
  );
}

export function CellPicker({
  anchor,
  frame,
  onPick,
  onHover,
  onClose
}: {
  anchor: () => HTMLElement | null;
  frame: () => HTMLElement | null;
  onPick: (kind: BlockKind) => void;
  onHover: (kind: BlockKind | null) => void;
  onClose: (back: boolean) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const latest = useRef({ onClose, anchor, frame });
  const [host] = useState<HTMLElement>(() => anchor()?.closest<HTMLElement>('dialog:modal') ?? document.body);
  useLayoutEffect(() => {
    latest.current = { onClose, anchor, frame };
  });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const place = () => {
      const a = latest.current.anchor()?.getBoundingClientRect();
      if (!a) return;
      const f = latest.current.frame()?.getBoundingClientRect();
      const vw = document.documentElement.clientWidth;
      const vh = document.documentElement.clientHeight;
      const w = el.offsetWidth;
      const h = el.offsetHeight;
      const lo = Math.max(MARGIN, f?.left ?? MARGIN);
      const hi = Math.min(vw - MARGIN, f?.right ?? vw - MARGIN) - w;
      const left = Math.max(lo, Math.min(hi, a.left + a.width / 2 - w / 2));
      const below = a.bottom + 4 + h <= vh - MARGIN || a.top - 4 - h < MARGIN;
      el.style.left = `${Math.max(MARGIN, left)}px`;
      el.style.top = `${below ? Math.min(a.bottom + 4, vh - h - MARGIN) : a.top - 4 - h}px`;
    };
    place();
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    return () => {
      window.removeEventListener('scroll', place, true);
      window.removeEventListener('resize', place);
    };
  }, [host]);
  useEffect(() => {
    ref.current?.querySelector<HTMLElement>('button')?.focus({ preventScroll: true });
    const outside = (e: globalThis.PointerEvent) => {
      if (e.target instanceof Node && ref.current?.contains(e.target)) return;
      latest.current.onClose(false);
    };
    const escape = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      e.preventDefault();
      latest.current.onClose(true);
    };
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('keydown', escape);
    };
  }, [host]);
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const by = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowDown' ? PICK_COLS : e.key === 'ArrowUp' ? -PICK_COLS : 0;
    if (!by) return;
    e.preventDefault();
    const all = [...(ref.current?.querySelectorAll<HTMLElement>('button') ?? [])];
    const at = all.indexOf(document.activeElement as HTMLElement);
    all[Math.max(0, Math.min(all.length - 1, at + by))]?.focus();
  };
  return createPortal(
    <div
      ref={ref}
      id="about-cell-picker"
      role="dialog"
      aria-label="add block"
      data-tool-pop=""
      onKeyDown={onKeyDown}
      onPointerLeave={() => onHover(null)}
      className="fixed left-0 top-0 z-[60] grid grid-cols-7 gap-1 rounded-panel border border-primaryStroke bg-backgroundSecondary p-2 text-textSecondary motion-safe:animate-[about-pop_160ms_ease-out]"
    >
      {BLOCK_KINDS.map((kind) => (
        <Tooltip key={kind} content={kindWord(kind)}>
          <button
            id={`about-pick-${kind}`}
            type="button"
            aria-label={kindWord(kind)}
            onPointerEnter={() => onHover(kind)}
            onFocus={() => onHover(kind)}
            onClick={() => onPick(kind)}
            className="flex size-8 items-center justify-center rounded-control border border-primaryStroke bg-background transition-colors hover:border-primaryBlue hover:text-textPrimary focus-visible:border-primaryBlue focus-visible:outline-none active:scale-[0.97] motion-reduce:active:scale-100"
          >
            {KIND_ICON[kind]}
          </button>
        </Tooltip>
      ))}
    </div>,
    host
  );
}

export function Resize({
  axis,
  value,
  max,
  pitch,
  onSize,
  onHeld
}: {
  axis: 'w' | 'h';
  value: number;
  max: number;
  pitch: () => number;
  onSize: (n: number) => void;
  onHeld: (on: boolean) => void;
}) {
  const grab = useRef<{ at: number; value: number; pitch: number; max: number } | null>(null);
  const [held, setHeldState] = useState(false);
  const setHeld = (on: boolean) => {
    setHeldState(on);
    onHeld(on);
  };
  const across = axis === 'w';
  const onPointerDown = (e: PointerEvent<HTMLButtonElement>) => {
    e.preventDefault();
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    grab.current = { at: across ? e.clientX : e.clientY, value, pitch: pitch(), max };
    setHeld(true);
  };
  const onPointerMove = (e: PointerEvent<HTMLButtonElement>) => {
    const g = grab.current;
    if (!g) return;
    const next = Math.max(1, Math.min(g.max, Math.round(g.value + ((across ? e.clientX : e.clientY) - g.at) / g.pitch)));
    if (next !== value) onSize(next);
  };
  const end = () => {
    grab.current = null;
    setHeld(false);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    const by = e.key === (across ? 'ArrowRight' : 'ArrowDown') ? 1 : e.key === (across ? 'ArrowLeft' : 'ArrowUp') ? -1 : 0;
    if (!by) return;
    e.preventDefault();
    e.stopPropagation();
    const next = Math.max(1, Math.min(max, value + by));
    if (next !== value) onSize(next);
  };
  return (
    <span className={cn('absolute flex', across ? '-right-2 top-1/2 -translate-y-1/2' : '-bottom-2 left-1/2 -translate-x-1/2')}>
      <Tooltip content={held ? null : 'drag to resize'} at="bottom">
        <button
          id={`about-resize-${axis}`}
          type="button"
          role="slider"
          aria-label={across ? 'width' : 'height'}
          aria-orientation={across ? 'horizontal' : 'vertical'}
          aria-valuemin={1}
          aria-valuemax={max}
          aria-valuenow={value}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={end}
          onPointerCancel={end}
          onKeyDown={onKeyDown}
          className={cn(
            "relative touch-none rounded-control border border-primaryBlue bg-primaryBlue before:absolute before:content-['']",
            across ? 'h-10 w-3 cursor-ew-resize before:-inset-x-2 before:-inset-y-1' : 'h-3 w-10 cursor-ns-resize before:-inset-x-1 before:-inset-y-2',
            held && 'bg-textPrimary'
          )}
        />
      </Tooltip>
    </span>
  );
}

export function SizePill({ w, h, on }: { w: number; h: number; on: boolean }) {
  return (
    <span
      aria-hidden
      id="about-size-pill"
      className={cn(
        'pointer-events-none absolute bottom-3 right-3 rounded-control bg-primaryBlue px-1.5 py-0.5 text-[11px] font-semibold tabular-nums text-white transition-opacity duration-[250ms] ease-out',
        on ? 'opacity-100' : 'opacity-0'
      )}
    >
      {w}×{h}
    </span>
  );
}
