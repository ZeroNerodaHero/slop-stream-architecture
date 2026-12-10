import {
  RiAddLine,
  RiBarChart2Line,
  RiCalendarLine,
  RiCheckboxBlankLine,
  RiDoubleQuotesL,
  RiGalleryView2,
  RiGroupLine,
  RiHeading,
  RiMultiImageLine,
  RiMusic2Line,
  RiSeparator,
  RiStackLine,
  RiText,
  RiVideoLine
} from '@remixicon/react';
import {
  type CSSProperties,
  type FocusEvent,
  type KeyboardEvent,
  memo,
  type PointerEvent,
  type ReactNode,
  type Ref,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState
} from 'react';
import { createPortal } from 'react-dom';

import { ADD_KINDS, type BlockKind, cellPx, gapFor, kindWord, LEGACY_COLS, PICK_COLS, PICK_GRID, type Rect } from '@/infra/about-blocks';
import { Tooltip } from '@/shared-components/Tooltip';
import { cn } from '@/utils/cn';

export const KIND_ICON: Record<BlockKind, ReactNode> = {
  heading: <RiHeading size={14} aria-hidden />,
  text: <RiText size={14} aria-hidden />,
  panel: <RiStackLine size={14} aria-hidden />,
  image: <RiMultiImageLine size={14} aria-hidden />,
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

const MARGIN = 8;

export function area(r: Rect): CSSProperties {
  return { gridColumn: `${r.col} / span ${r.w}`, gridRow: `${r.row} / span ${r.h}` };
}

export function spareFade(row: number, base: number, cols: number): number {
  return row <= base ? 1 : Math.max(0.1, 0.5 - ((0.09 * LEGACY_COLS) / cols) * (row - base - 1));
}

export type Foot = { rect: Rect; bad: boolean };
export type Geo = { pitch: number; cell: number; gap: number; cols: number; rows: number };

export function geoOf(width: number, cols: number, rows: number): Geo {
  const gap = gapFor(cols);
  const cell = cellPx(width, cols);
  return { pitch: cell + gap, cell, gap, cols, rows };
}

function box(r: Rect, g: Geo) {
  return { x: (r.col - 1) * g.pitch, y: (r.row - 1) * g.pitch, width: Math.max(0, r.w * g.pitch - g.gap), height: Math.max(0, r.h * g.pitch - g.gap) };
}

type Box = { x: number; y: number; width: number; height: number };
type Band = { y: number; h: number };

const NONE: Box = { x: 0, y: 0, width: 0, height: 0 };
const BAND_PX = 256;

function bandsOf(g: Geo): Band[] {
  const h = Math.max(0, g.rows * g.pitch - g.gap);
  const per = Math.max(1, Math.floor(BAND_PX / g.pitch));
  const cuts = [0];
  for (let row = per; row < g.rows; row += per) cuts.push(Math.floor(row * g.pitch - g.gap / 2));
  return cuts.map((y, i) => ({ y, h: (cuts[i + 1] ?? h) - y }));
}

function inBand(b: Box, band: Band): Box {
  return b.width > 0 && b.height > 0 && b.y < band.y + band.h && b.y + b.height > band.y ? b : NONE;
}

function bandRest(g: Geo, band: Band, b: Box): string {
  const w = g.cols * g.pitch - g.gap;
  const all = `M0 ${band.y}H${w}V${band.y + band.h}H0Z`;
  if (b.width === 0) return all;
  const top = Math.max(b.y, band.y);
  const height = Math.min(b.y + b.height, band.y + band.h) - top;
  return `${all}M${b.x} ${top}h${b.width}v${height}h${-b.width}Z`;
}

function setAttr(el: Element, name: string, value: string) {
  if (el.getAttribute(name) !== value) el.setAttribute(name, value);
}

function setBox(el: Element | null | undefined, b: Box) {
  if (!el) return;
  setAttr(el, 'x', String(b.x));
  setAttr(el, 'y', String(b.y));
  setAttr(el, 'width', String(b.width));
  setAttr(el, 'height', String(b.height));
}

function eachBand(root: Element | null, fn: (svg: SVGSVGElement, band: Band) => void) {
  if (!root) return;
  for (const svg of root.querySelectorAll<SVGSVGElement>('svg[data-band]')) fn(svg, { y: Number(svg.dataset.y), h: Number(svg.dataset.h) });
}

export function footClass(bad: boolean, rect: Rect, rows: number): string {
  return cn(
    'pointer-events-none rounded-card border-[1.5px] border-dashed',
    rect.row + rect.h - 1 <= rows ? 'absolute inset-0' : 'relative',
    bad ? 'border-decrease bg-decrease/[0.16]' : 'border-primaryBlue bg-primaryBlue/[0.07]'
  );
}

export function drawFoot(root: Element | null, el: HTMLElement | null, g: Geo, foot: Foot) {
  if (el) {
    el.style.gridColumn = `${foot.rect.col} / span ${foot.rect.w}`;
    el.style.gridRow = `${foot.rect.row} / span ${foot.rect.h}`;
    el.className = footClass(foot.bad, foot.rect, g.rows);
    if (foot.bad) el.dataset.bad = 'true';
    else delete el.dataset.bad;
  }
  const b = box(foot.rect, g);
  eachBand(root, (svg, band) => {
    const rest = svg.querySelector('[data-rest]');
    if (rest) setAttr(rest, 'd', bandRest(g, band, inBand(b, band)));
    setBox(svg.querySelector('[data-foot="ok"]'), foot.bad ? NONE : inBand(b, band));
    setBox(svg.querySelector('[data-foot="bad"]'), foot.bad ? inBand(b, band) : NONE);
  });
}

export function drawKnock(root: Element | null, id: string, r: Rect, g: Geo) {
  const b = box(r, g);
  eachBand(root, (svg, band) => setBox(svg.querySelector(`[data-knock="${CSS.escape(id)}"]`), inBand(b, band)));
}

export function drawHoverKnock(root: Element | null, at: { col: number; row: number } | null, g: Geo) {
  const b = at ? box({ ...at, w: 1, h: 1 }, g) : NONE;
  eachBand(root, (svg, band) => setBox(svg.querySelector('[data-hover-knock]'), inBand(b, band)));
}

const TONE = {
  n: { tile: 'fill-textPrimary/[0.055]', dot: 'fill-secondaryStroke', k: 0.12, max: 5 },
  ok: { tile: 'fill-primaryBlue/[0.14]', dot: 'fill-primaryBlue', k: 0.17, max: 7 },
  bad: { tile: 'fill-decrease/[0.16]', dot: 'fill-decrease', k: 0.17, max: 7 }
} as const;

function Tiles({ id, g, tone }: { id: string; g: Geo; tone: keyof typeof TONE }) {
  const t = TONE[tone];
  return (
    <pattern id={id} patternUnits="userSpaceOnUse" width={g.pitch} height={g.pitch}>
      <rect width={g.cell} height={g.cell} className={cn(t.tile, 'soft:hidden bubble:hidden')} />
      <rect width={g.cell} height={g.cell} rx={0.22 * g.cell} className={cn(t.tile, 'hidden soft:inline')} />
      <circle cx={g.cell / 2} cy={g.cell / 2} r={Math.min(t.k * g.cell, t.max)} className={cn(t.dot, 'hidden bubble:inline')} />
    </pattern>
  );
}

type BandProps = {
  id: string;
  g: Geo;
  band: Band;
  base: number;
  blocks: MarkProps['blocks'];
  skip: string | undefined;
  holeBox: Box;
  footBox: Box;
  bad: boolean;
};

function sameBox(a: Box, b: Box): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

function sameBand(a: BandProps, b: BandProps): boolean {
  return (
    a.id === b.id &&
    a.g.pitch === b.g.pitch &&
    a.g.cols === b.g.cols &&
    a.g.rows === b.g.rows &&
    a.band.y === b.band.y &&
    a.band.h === b.band.h &&
    a.base === b.base &&
    a.skip === b.skip &&
    a.bad === b.bad &&
    sameBox(a.holeBox, b.holeBox) &&
    sameBox(a.footBox, b.footBox) &&
    sameBlocks(a.blocks, b.blocks)
  );
}

const MarkBand = memo(function MarkBand({ id, g, band, base, blocks, skip, holeBox, footBox, bad }: BandProps) {
  const w = Math.max(0, g.cols * g.pitch - g.gap);
  const spare: ReactNode[] = [];
  for (let row = base + 1; row <= g.rows; row += 1) {
    const y = (row - 1) * g.pitch;
    if (y < band.y + band.h && y + g.pitch > band.y)
      spare.push(<rect key={row} y={y} width={w} height={g.pitch} fill="white" fillOpacity={spareFade(row, base, g.cols)} />);
  }
  return (
    <svg
      data-band=""
      data-y={band.y}
      data-h={band.h}
      width={w}
      height={band.h}
      viewBox={`0 ${band.y} ${w} ${band.h}`}
      style={{ top: band.y }}
      className="absolute left-0"
    >
      <defs>
        <Tiles id={`${id}-n`} g={g} tone="n" />
        <Tiles id={`${id}-ok`} g={g} tone="ok" />
        <Tiles id={`${id}-bad`} g={g} tone="bad" />
        <mask id={`${id}-m`} maskUnits="userSpaceOnUse" x={0} y={band.y} width={w} height={band.h}>
          <rect width={w} height={Math.min(base, g.rows) * g.pitch} fill="white" />
          {spare}
          {blocks.map((b) => (b.id === skip ? null : <rect key={b.id} data-knock={b.id} {...inBand(box(b, g), band)} fill="black" />))}
          {holeBox.width > 0 && <rect {...holeBox} fill="black" />}
          <rect data-hover-knock="" {...NONE} fill="black" />
        </mask>
      </defs>
      <g mask={`url(#${id}-m)`}>
        <path data-rest="" d={bandRest(g, band, footBox)} fillRule="evenodd" fill={`url(#${id}-n)`} />
        <rect data-foot="ok" {...(bad ? NONE : footBox)} fill={`url(#${id}-ok)`} />
        <rect data-foot="bad" {...(bad ? footBox : NONE)} fill={`url(#${id}-bad)`} />
      </g>
    </svg>
  );
}, sameBand);

export const MarkerLayer = memo(function MarkerLayer({ g, base, blocks, skip, hole, foot, svgRef }: MarkProps) {
  const id = `about-marks-${useId().replace(/[^\w-]/g, '')}`;
  const w = Math.max(0, g.cols * g.pitch - g.gap);
  const h = Math.max(0, g.rows * g.pitch - g.gap);
  return (
    <div ref={svgRef} id="about-marks" aria-hidden style={{ width: w, height: h }} className="pointer-events-none absolute left-0 top-0">
      {bandsOf(g).map((band, i) => {
        const footBox = foot ? inBand(box(foot.rect, g), band) : NONE;
        return (
          <MarkBand
            key={i}
            id={`${id}-${i}`}
            g={g}
            band={band}
            base={base}
            blocks={blocks}
            skip={skip}
            holeBox={hole ? inBand(box(hole, g), band) : NONE}
            footBox={footBox}
            bad={Boolean(foot?.bad) && footBox.width > 0}
          />
        );
      })}
    </div>
  );
}, sameMarks);

function sameRect(a: Rect | null | undefined, b: Rect | null | undefined): boolean {
  if (!a || !b) return !a && !b;
  return a.col === b.col && a.row === b.row && a.w === b.w && a.h === b.h;
}

type MarkProps = {
  g: Geo;
  base: number;
  blocks: readonly (Rect & { id: string })[];
  skip: string | undefined;
  hole: Rect | null;
  foot: Foot | null;
  svgRef: Ref<HTMLDivElement>;
};

function sameBlocks(a: MarkProps['blocks'], b: MarkProps['blocks']): boolean {
  return a === b || (a.length === b.length && a.every((x, i) => x.id === b[i]?.id && sameRect(x, b[i])));
}

function sameMarks(a: MarkProps, b: MarkProps): boolean {
  return (
    a.g.pitch === b.g.pitch &&
    a.g.cols === b.g.cols &&
    a.g.rows === b.g.rows &&
    a.base === b.base &&
    sameBlocks(a.blocks, b.blocks) &&
    a.skip === b.skip &&
    a.svgRef === b.svgRef &&
    sameRect(a.hole, b.hole) &&
    sameRect(a.foot?.rect, b.foot?.rect) &&
    Boolean(a.foot?.bad) === Boolean(b.foot?.bad)
  );
}

export function HoverMark({ g, markRef }: { g: Geo; markRef: Ref<HTMLDivElement> }) {
  return (
    <div ref={markRef} aria-hidden id="about-hover" style={{ width: g.cell, height: g.cell }} className="group pointer-events-none absolute left-0 top-0">
      <span className="absolute inset-0 scale-100 rounded-cell border border-primaryBlue bg-primaryBlue/10 opacity-0 transition-[transform,opacity] duration-[120ms] ease-out group-data-[on]:scale-[1.15] group-data-[on]:opacity-100 bubble:inset-[calc(50%_-_min(12%,5px))] bubble:border-transparent bubble:bg-primaryBlue bubble:group-data-[on]:scale-[1.6] motion-reduce:!scale-100 motion-reduce:transition-none" />
    </div>
  );
}

export function CellCursor({
  col,
  row,
  quiet,
  cursorRef,
  onKeyDown,
  onFocus,
  onBlur
}: {
  col: number;
  row: number;
  quiet: boolean;
  cursorRef: Ref<HTMLButtonElement>;
  onKeyDown: (e: KeyboardEvent<HTMLButtonElement>) => void;
  onFocus: () => void;
  onBlur: (e: FocusEvent<HTMLButtonElement>) => void;
}) {
  return (
    <button
      ref={cursorRef}
      type="button"
      id="about-cell-cursor"
      data-cell={`${col}:${row}`}
      tabIndex={0}
      aria-label={`add block, column ${col} row ${row}`}
      onKeyDown={onKeyDown}
      onFocus={onFocus}
      onBlur={onBlur}
      style={{ gridColumn: col, gridRow: row }}
      className={cn(
        'group pointer-events-none relative min-w-0 rounded-cell border border-transparent opacity-0 focus:pointer-events-auto focus-visible:outline-none',
        !quiet && 'focus-visible:opacity-100'
      )}
    >
      {!quiet && (
        <>
          <span
            aria-hidden
            className="absolute inset-0 rounded-cell border border-transparent group-focus-visible:border-primaryBlue group-focus-visible:bg-primaryBlue/10"
          />
          <RiAddLine size={18} aria-hidden className="pointer-events-none absolute inset-0 m-auto size-[min(18px,60%)] text-primaryBlue" />
        </>
      )}
    </button>
  );
}

export function Footprint({ rect, bad, rows, footRef }: { rect: Rect; bad: boolean; rows: number; footRef?: Ref<HTMLDivElement> }) {
  return <div ref={footRef} aria-hidden id="about-footprint" data-bad={bad || undefined} style={area(rect)} className={footClass(bad, rect, rows)} />;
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
      className={cn(
        'fixed left-0 top-0 z-[60] grid gap-1 rounded-panel border border-primaryStroke bg-backgroundSecondary p-2 text-textSecondary motion-safe:animate-[about-pop_160ms_ease-out]',
        PICK_GRID[PICK_COLS]
      )}
    >
      {ADD_KINDS.map((kind) => (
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

export function buzz() {
  if (typeof navigator.vibrate === 'function') navigator.vibrate(6);
}

export function Resize({
  axis,
  value,
  max,
  pitch,
  onSize,
  onPreview,
  onHeld,
  big = false
}: {
  axis: 'w' | 'h';
  value: number;
  max: number;
  pitch: () => number;
  onSize: (n: number) => void;
  onPreview: (n: number) => void;
  onHeld: (on: boolean) => void;
  big?: boolean;
}) {
  const grab = useRef<{ at: number; value: number; pitch: number; max: number; shown: number } | null>(null);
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
    grab.current = { at: across ? e.clientX : e.clientY, value, pitch: pitch(), max, shown: value };
    setHeld(true);
  };
  const onPointerMove = (e: PointerEvent<HTMLButtonElement>) => {
    const g = grab.current;
    if (!g) return;
    const next = Math.max(1, Math.min(g.max, Math.round(g.value + ((across ? e.clientX : e.clientY) - g.at) / g.pitch)));
    if (next === g.shown) return;
    g.shown = next;
    e.currentTarget.setAttribute('aria-valuenow', String(next));
    if (big) buzz();
    onPreview(next);
  };
  const end = (e: PointerEvent<HTMLButtonElement>) => {
    const g = grab.current;
    grab.current = null;
    if (g && g.shown !== g.value) {
      if (e.type === 'pointerup') onSize(g.shown);
      else {
        e.currentTarget.setAttribute('aria-valuenow', String(g.value));
        onPreview(g.value);
      }
    }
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
    <span className={cn('absolute flex', across ? '-right-2 top-1/2 -translate-y-1/2' : '-bottom-2 left-1/2 -translate-x-1/2', big && 'scale-[var(--about-unzoom)]')}>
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
            big && (across ? 'before:-inset-x-4 before:-inset-y-2' : 'before:-inset-x-2 before:-inset-y-4'),
            held && 'bg-textPrimary'
          )}
        />
      </Tooltip>
    </span>
  );
}

export function ResizeCorner({
  w,
  h,
  maxW,
  maxH,
  pitch,
  fits,
  onSize,
  onPreview,
  onHeld
}: {
  w: number;
  h: number;
  maxW: number;
  maxH: number;
  pitch: () => number;
  fits: (w: number, h: number) => boolean;
  onSize: (w: number, h: number) => void;
  onPreview: (w: number, h: number) => void;
  onHeld: (on: boolean) => void;
}) {
  const grab = useRef<{ x: number; y: number; pitch: number; w: number; h: number } | null>(null);
  const [held, setHeldState] = useState(false);
  const setHeld = (on: boolean) => {
    setHeldState(on);
    onHeld(on);
  };
  const onPointerDown = (e: PointerEvent<HTMLButtonElement>) => {
    e.preventDefault();
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    grab.current = { x: e.clientX, y: e.clientY, pitch: pitch(), w, h };
    setHeld(true);
  };
  const onPointerMove = (e: PointerEvent<HTMLButtonElement>) => {
    const g = grab.current;
    if (!g) return;
    const nw = Math.max(1, Math.min(maxW, Math.round(w + (e.clientX - g.x) / g.pitch)));
    const nh = Math.max(1, Math.min(maxH, Math.round(h + (e.clientY - g.y) / g.pitch)));
    if ((nw === g.w && nh === g.h) || !fits(nw, nh)) return;
    g.w = nw;
    g.h = nh;
    buzz();
    onPreview(nw, nh);
  };
  const end = (e: PointerEvent<HTMLButtonElement>) => {
    const g = grab.current;
    grab.current = null;
    if (g && (g.w !== w || g.h !== h)) {
      if (e.type === 'pointerup') onSize(g.w, g.h);
      else onPreview(w, h);
    }
    setHeld(false);
  };
  return (
    <span className="absolute -bottom-2 -right-2 flex scale-[var(--about-unzoom)]">
      <Tooltip content={held ? null : 'drag to resize'} at="bottom">
        <button
          id="about-resize-wh"
          type="button"
          aria-label="resize"
          tabIndex={-1}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={end}
          onPointerCancel={end}
          className={cn(
            "relative size-4 cursor-nwse-resize touch-none rounded-control border border-primaryBlue bg-primaryBlue before:absolute before:-inset-3.5 before:content-['']",
            held && 'bg-textPrimary'
          )}
        />
      </Tooltip>
    </span>
  );
}

export function SizePill({ w, h, on, big = false }: { w: number; h: number; on: boolean; big?: boolean }) {
  return (
    <span
      aria-hidden
      id="about-size-pill"
      className={cn(
        'pointer-events-none absolute bottom-3 right-3 rounded-control bg-primaryBlue px-1.5 py-0.5 text-[11px] font-semibold tabular-nums text-white transition-opacity duration-[250ms] ease-out',
        big && 'origin-bottom-right scale-[var(--about-unzoom)]',
        on ? 'opacity-100' : 'opacity-0'
      )}
    >
      {`${w}×${h}`}
    </span>
  );
}
