import type { Socials } from './socials.ts';

export const BLOCK_KINDS = ['heading', 'text', 'panel', 'image', 'gallery', 'buttons', 'socials', 'schedule', 'clip', 'sound', 'stats', 'quote', 'divider'] as const;
export type BlockKind = (typeof BLOCK_KINDS)[number];
export const RETIRED_KINDS: ReadonlySet<BlockKind> = new Set(['quote', 'divider', 'gallery', 'panel', 'buttons', 'clip']);
export const ADD_KINDS: readonly BlockKind[] = BLOCK_KINDS.filter((k) => k !== 'heading' && !RETIRED_KINDS.has(k));

export function pickCols(n: number): number {
  return n <= 6 ? 3 : 4;
}

export const PICK_COLS = pickCols(ADD_KINDS.length);
export const PICK_GRID: Record<number, string> = { 3: 'grid-cols-3', 4: 'grid-cols-4' };
export const PHONES = ['full', 'half', 'hide'] as const;
export type Phone = (typeof PHONES)[number];
export const FILLS = ['none', 'card', 'accent', 'image'] as const;
export type Fill = (typeof FILLS)[number];
export const FONTS = ['geist', 'mono', 'serif', 'display'] as const;
export type Font = (typeof FONTS)[number];
export const ALIGNS = ['left', 'center', 'right'] as const;
export type Align = (typeof ALIGNS)[number];
export const ACCENTS = ['', '#5b3ea6', '#1fa58c', '#c4772b', '#c43b5c', '#4f8bff'] as const;
export type FileKind = 'image' | 'video' | 'sound';
export const COLOR_KEYS = ['accent', 'paint', 'ink', 'edge', 'tint', 'from', 'to'] as const;
export type ColorKey = (typeof COLOR_KEYS)[number];

export interface Hsv {
  h: number;
  s: number;
  v: number;
}

export function cleanHex(raw: string): string | null {
  const t = raw.trim().toLowerCase();
  const hex = t.startsWith('#') ? t : `#${t}`;
  return /^#[0-9a-f]{6}$/.test(hex) ? hex : null;
}

export function hexToHsv(hex: string): Hsv {
  const ok = cleanHex(hex) ?? '#000000';
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(ok.slice(i, i + 2), 16) / 255) as [number, number, number];
  const max = Math.max(r, g, b);
  const d = max - Math.min(r, g, b);
  let h = 0;
  if (d > 0) {
    if (max === r) h = ((g - b) / d + 6) % 6;
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
  }
  return { h: h * 60, s: max === 0 ? 0 : d / max, v: max };
}

export function hsvToHex({ h, s, v }: Hsv): string {
  const hue = (((h % 360) + 360) % 360) / 60;
  const sat = Math.min(1, Math.max(0, s));
  const val = Math.min(1, Math.max(0, v));
  const f = (n: number) => {
    const k = (n + hue) % 6;
    return val - val * sat * Math.max(0, Math.min(k, 4 - k, 1));
  };
  return `#${[f(5), f(3), f(1)]
    .map((c) =>
      Math.round(c * 255)
        .toString(16)
        .padStart(2, '0')
    )
    .join('')}`;
}

export function inkOn(hex: string): string {
  const ok = cleanHex(hex);
  if (!ok) return '#ffffff';
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(ok.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.179 ? '#000000' : '#ffffff';
}

export const GRID_PRESETS = { small: 8, normal: 16, large: 32 } as const;
export type GridPreset = keyof typeof GRID_PRESETS;
export const PHONE_PRESETS = { small: 1, normal: 2, large: 3 } as const;
export const PHONE_COLS = PHONE_PRESETS.normal;
export const LEGACY_COLS = 10;
export const NEW_COLS = GRID_PRESETS.normal;
const SPARE = 20;
const ROWS_MIN = 10;
const ROWS_MAX = 100;
const H_MAX = 20;
const UNIT_PX = 66;
const CHARS_PER_CELL = 9;
const GAP = 8;
const TIGHT_GAP = 4;
const OLD_COLS = 12;
const OLD_MIN = 3;
export const BLOCKS_MAX = 60;
export const TITLE_MAX = 80;
export const SUB_MAX = 160;
export const LABEL_MAX = 40;
export const MD_MAX = 10_000;
export const ITEMS_MAX = 12;
export const LINK_MAX = 500;
export const DAY_MAX = 500;

export const GRID_PRESET_NAMES = Object.keys(GRID_PRESETS) as GridPreset[];

export function presetOf(cols: number): GridPreset | null {
  return GRID_PRESET_NAMES.find((p) => GRID_PRESETS[p] === cols) ?? null;
}

export function colsOf(raw: unknown): number {
  return typeof raw === 'number' && (raw === LEGACY_COLS || presetOf(raw) !== null) ? raw : LEGACY_COLS;
}

export function phonePresetOf(pcols: number): GridPreset | null {
  return GRID_PRESET_NAMES.find((p) => PHONE_PRESETS[p] === pcols) ?? null;
}

export function pcolsOf(raw: unknown): number {
  return typeof raw === 'number' && phonePresetOf(raw) !== null ? raw : PHONE_COLS;
}

export function withCols(page: AboutPage): AboutPage {
  return { ...page, cols: colsOf(page.cols), pcols: pcolsOf(page.pcols) };
}

function scaled(n: number, cols: number): number {
  return Math.floor((n * cols) / LEGACY_COLS);
}

export function rowsMax(cols: number): number {
  return scaled(ROWS_MAX, cols);
}

export function hMax(cols: number): number {
  return scaled(H_MAX, cols);
}

export function rowsMin(cols: number): number {
  return scaled(ROWS_MIN, cols);
}

export function spareRows(cols: number): number {
  return scaled(SPARE, cols);
}

export function gapFor(cols: number): number {
  return cols >= GRID_PRESETS.large ? TIGHT_GAP : GAP;
}

export function unitPx(cols: number): number {
  return (UNIT_PX * LEGACY_COLS) / cols;
}

export interface BlockItem {
  file: number;
  label: string;
  href: string;
}

export interface AboutBlock {
  id: string;
  kind: BlockKind;
  col: number;
  row: number;
  w: number;
  h: number;
  phone: Phone;
  fill: Fill;
  accent: string;
  paint: string;
  ink: string;
  edge: string;
  tint: string;
  from: string;
  to: string;
  font: Font;
  align: Align;
  href: string;
  title: string;
  sub: string;
  md: string;
  file: number;
  bg: number;
  label: string;
  link: string;
  socials: boolean;
  items: BlockItem[];
  days?: string[];
  html?: string;
  video?: boolean;
}

export interface AboutPage {
  blocks: AboutBlock[];
  cols: number;
  pcols?: number;
  followers: number;
  streams: number;
  joined: string | null;
  avatar: number | null;
  socials: Socials;
  changed?: boolean;
}

export interface Wants {
  title?: boolean;
  sub?: boolean;
  md?: boolean;
  href?: boolean;
  button?: boolean;
  items?: boolean;
  file?: FileKind;
}

export const WANTS: Record<BlockKind, Wants> = {
  heading: { title: true, sub: true, href: true },
  text: { md: true, href: true },
  panel: { title: true, md: true, href: true, button: true, file: 'image' },
  image: { href: true, file: 'image' },
  gallery: { items: true },
  buttons: { items: true },
  socials: { title: true },
  schedule: { title: true, md: true },
  clip: { title: true, file: 'video' },
  sound: { title: true, file: 'sound' },
  stats: {},
  quote: { md: true, sub: true },
  divider: { title: true }
};

export const FONT_WORD: Record<Font, string> = { geist: 'geist', mono: 'geist mono', serif: 'serif', display: 'display' };

function oldSpan(kind: BlockKind): number {
  if (kind === 'heading' || kind === 'gallery' || kind === 'divider') return 12;
  if (kind === 'buttons' || kind === 'socials' || kind === 'schedule' || kind === 'sound' || kind === 'stats') return 4;
  return 6;
}

export function defaultRows(kind: BlockKind): number {
  if (kind === 'panel' || kind === 'image' || kind === 'gallery' || kind === 'schedule' || kind === 'clip') return 3;
  if (kind === 'socials' || kind === 'sound' || kind === 'stats' || kind === 'divider') return 1;
  return 2;
}

export function startRows(kind: BlockKind, cols: number): number {
  return Math.max(1, Math.round((defaultRows(kind) * cols) / LEGACY_COLS));
}

export const GROWS: ReadonlySet<BlockKind> = new Set(['text', 'quote', 'panel', 'schedule']);

function textRows(b: Pick<AboutBlock, 'kind' | 'title' | 'md'>, w: number, cols: number): number {
  const per = Math.max(8, Math.floor((w * CHARS_PER_CELL * LEGACY_COLS) / cols));
  let lines = ((b.kind === 'panel' || b.kind === 'schedule') && b.title.trim() ? 1 : 0) + (b.kind === 'schedule' ? 1 : 0);
  for (const l of b.md.split(/\r\n|\r|\n/)) {
    const n = [...l.trim()].length;
    if (n > 0) lines += Math.ceil(n / per);
  }
  const unit = UNIT_PX * LEGACY_COLS;
  return Math.floor(((lines * 20 + 28) * cols + unit - 1) / unit);
}

export function rowsFor(b: Pick<AboutBlock, 'kind' | 'title' | 'md'>, w: number, cols: number): number {
  const d = defaultRows(b.kind);
  return GROWS.has(b.kind) ? Math.min(hMax(cols), Math.max(d, textRows(b, w, cols))) : d;
}

export interface Rect {
  col: number;
  row: number;
  w: number;
  h: number;
}

export function rectOf(b: Rect): Rect {
  return { col: b.col, row: b.row, w: b.w, h: b.h };
}

export function overlaps(a: Rect, b: Rect): boolean {
  return a.col < b.col + b.w && b.col < a.col + a.w && a.row < b.row + b.h && b.row < a.row + a.h;
}

export function onGrid(r: Rect, cols: number): boolean {
  return r.col >= 1 && r.w >= 1 && r.col + r.w - 1 <= cols && r.row >= 1 && r.h >= 1 && r.h <= hMax(cols) && r.row + r.h - 1 <= rowsMax(cols);
}

export function fits(blocks: readonly (Rect & { id: string })[], r: Rect, cols: number, skip?: string): boolean {
  return onGrid(r, cols) && !blocks.some((b) => b.id !== skip && overlaps(b, r));
}

export function usedRows(blocks: readonly Rect[]): number {
  return blocks.reduce((m, b) => Math.max(m, b.row + b.h - 1), 0);
}

export function editRows(blocks: readonly Rect[], cols: number, reach = 0): number {
  return Math.min(rowsMax(cols), Math.max(usedRows(blocks), rowsMin(cols), reach) + spareRows(cols));
}

export function covering(blocks: readonly (Rect & { id: string })[], col: number, row: number, skip?: string): string | null {
  return blocks.find((b) => b.id !== skip && col >= b.col && col < b.col + b.w && row >= b.row && row < b.row + b.h)?.id ?? null;
}

export interface Occupancy {
  cols: number;
  rows: number;
  at: Int32Array;
  ids: string[];
}

export function occupancy(blocks: readonly (Rect & { id: string })[], cols: number): Occupancy {
  const rows = rowsMax(cols);
  const at = new Int32Array(cols * rows);
  const ids: string[] = [];
  blocks.forEach((b, i) => {
    ids.push(b.id);
    for (let row = Math.max(1, b.row); row < b.row + b.h && row <= rows; row += 1)
      for (let col = Math.max(1, b.col); col < b.col + b.w && col <= cols; col += 1) at[(row - 1) * cols + col - 1] = i + 1;
  });
  return { cols, rows, at, ids };
}

export function occupant(o: Occupancy, col: number, row: number, skip?: string): string | null {
  if (col < 1 || col > o.cols || row < 1 || row > o.rows) return null;
  const n = o.at[(row - 1) * o.cols + col - 1] ?? 0;
  const id = n > 0 ? (o.ids[n - 1] ?? null) : null;
  return id === skip ? null : id;
}

export function fitsIn(o: Occupancy, r: Rect, skip?: string): boolean {
  if (!onGrid(r, o.cols)) return false;
  for (let row = r.row; row < r.row + r.h; row += 1) for (let col = r.col; col < r.col + r.w; col += 1) if (occupant(o, col, row, skip) !== null) return false;
  return true;
}

export function firstEmpty(o: Occupancy, rows: number, skip?: string): { col: number; row: number } | null {
  for (let row = 1; row <= Math.min(rows, o.rows); row += 1) for (let col = 1; col <= o.cols; col += 1) if (occupant(o, col, row, skip) === null) return { col, row };
  return null;
}

export function cellAtPoint(x: number, y: number, pitch: number, cols: number, rows: number): { col: number; row: number } {
  const p = Math.max(1, pitch);
  return { col: Math.max(1, Math.min(cols, Math.floor(x / p) + 1)), row: Math.max(1, Math.min(rows, Math.floor(y / p) + 1)) };
}

export function freeRun(blocks: readonly (Rect & { id: string })[], col: number, row: number, cols: number, want = 1): Rect | null {
  const free = (c: number) => c >= 1 && c <= cols && covering(blocks, c, row) === null;
  if (!free(col) || row < 1 || row > rowsMax(cols)) return null;
  let a = col;
  let z = col;
  while (free(a - 1)) a -= 1;
  while (free(z + 1)) z += 1;
  for (let h = Math.min(want, hMax(cols), rowsMax(cols) - row + 1); h > 1; h -= 1) {
    const r = { col: a, row, w: z - a + 1, h };
    if (fits(blocks, r, cols)) return r;
  }
  return { col: a, row, w: z - a + 1, h: 1 };
}

export type Edge = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw';

export function grown(r: Rect, edge: Edge, dx: number, dy: number, cols: number, maxH: number, rows: number): Rect {
  let { col, row, w, h } = r;
  if (edge.includes('e')) w = Math.max(1, Math.min(cols - col + 1, r.w + dx));
  if (edge.includes('w')) {
    const x = Math.max(1 - r.col, Math.min(r.w - 1, dx));
    col = r.col + x;
    w = r.w - x;
  }
  if (edge.includes('s')) h = Math.max(1, Math.min(maxH, rows - row + 1, r.h + dy));
  if (edge.includes('n')) {
    const y = Math.max(1 - r.row, r.h - maxH, Math.min(r.h - 1, dy));
    row = r.row + y;
    h = r.h - y;
  }
  return { col, row, w, h };
}

export function reach(r: Rect, edge: Edge, dx: number, dy: number, cols: number, maxH: number, rows: number, fits: (r: Rect) => boolean): Rect {
  let x = dx;
  while (x !== 0 && !fits(grown(r, edge, x, 0, cols, maxH, rows))) x -= Math.sign(x);
  let y = dy;
  while (y !== 0 && !fits(grown(r, edge, x, y, cols, maxH, rows))) y -= Math.sign(y);
  return grown(r, edge, x, y, cols, maxH, rows);
}

export function biggest(blocks: readonly (Rect & { id: string })[], b: Rect & { id: string }, cols: number): { w: number; h: number } {
  let w = b.w;
  while (fits(blocks, { ...b, w: w + 1 }, cols, b.id)) w += 1;
  let h = b.h;
  while (fits(blocks, { ...b, h: h + 1 }, cols, b.id)) h += 1;
  return { w, h };
}

export function freeSpot(blocks: readonly (Rect & { id: string })[], w: number, h: number, cols: number, from = 1): Rect {
  for (let row = Math.max(1, from); row + h - 1 <= rowsMax(cols); row += 1) {
    for (let col = 1; col + w - 1 <= cols; col += 1) {
      const r = { col, row, w, h };
      if (fits(blocks, r, cols)) return r;
    }
  }
  return { col: 1, row: usedRows(blocks) + 1, w, h };
}

export function readingOrder<T extends Rect>(blocks: readonly T[]): T[] {
  return [...blocks].sort((a, b) => a.row - b.row || a.col - b.col);
}

export function rescaled<T extends Rect & { id: string }>(blocks: readonly T[], from: number, to: number): T[] {
  if (from === to) return [...blocks];
  const k = to / from;
  const placed: T[] = [];
  for (const b of readingOrder(blocks)) {
    const w = Math.min(to, Math.max(1, Math.round(b.w * k)));
    const h = Math.min(hMax(to), Math.max(1, Math.round(b.h * k)));
    const r = { ...b, w, h, col: Math.min(to - w + 1, Math.max(1, Math.round((b.col - 1) * k) + 1)), row: Math.max(1, Math.round((b.row - 1) * k) + 1) };
    while (r.row + h - 1 <= rowsMax(to) && placed.some((p) => overlaps(p, r))) r.row += 1;
    if (fits(placed, r, to)) {
      placed.push(r);
      continue;
    }
    const spot = [freeSpot(placed, w, h, to), freeSpot(placed, 1, 1, to)].find((s) => fits(placed, s, to));
    if (spot) placed.push({ ...b, ...spot });
  }
  const at = new Map(placed.map((b) => [b.id, b]));
  return blocks.flatMap((b) => at.get(b.id) ?? []);
}

function toTen(x: number): number {
  return Math.floor((x * LEGACY_COLS * 2 + OLD_COLS) / (OLD_COLS * 2));
}

type Loose = Omit<AboutBlock, 'col' | 'row' | 'w' | 'h'> & Partial<Rect> & { span?: number };

export function flowed(blocks: readonly Loose[]): AboutBlock[] {
  const out: AboutBlock[] = [];
  let x = 0;
  let row = 1;
  let tallest = 0;
  for (const b of blocks) {
    const span = b.span && b.span > 0 ? Math.min(OLD_COLS, Math.max(OLD_MIN, Math.round(b.span))) : oldSpan(b.kind);
    if (x + span > OLD_COLS) {
      row += tallest;
      x = 0;
      tallest = 0;
    }
    const start = toTen(x);
    const w = Math.max(1, toTen(x + span) - start);
    const h = rowsFor(b, w, LEGACY_COLS);
    const { span: _span, ...rest } = b;
    out.push({ ...rest, col: start + 1, row, w, h });
    x += span;
    tallest = Math.max(tallest, h);
  }
  return out;
}

export function gridded(blocks: readonly Loose[], cols: number): AboutBlock[] {
  const placed = blocks.length > 0 && blocks.every((b) => !b.col && !b.row && !b.w && !b.h) ? flowed(blocks) : (blocks as AboutBlock[]);
  const out: AboutBlock[] = [];
  let used = 0;
  for (const raw of placed) {
    const w = raw.w > 0 ? Math.min(cols, raw.w) : cols;
    const b = {
      ...raw,
      w,
      h: raw.h > 0 ? Math.min(hMax(cols), raw.h) : defaultRows(raw.kind),
      col: Math.min(cols - w + 1, Math.max(1, raw.col || 1)),
      row: Math.max(1, raw.row || 1)
    };
    if (!fits(out, b, cols)) {
      b.row = used + 1;
      b.h = Math.min(b.h, rowsMax(cols) - b.row + 1);
      if (b.h < 1) continue;
    }
    out.push(b.col === raw.col && b.row === raw.row && b.w === raw.w && b.h === raw.h ? raw : b);
    used = Math.max(used, b.row + b.h - 1);
  }
  return out;
}

export function cellPx(width: number, cols: number): number {
  return Math.max(1, (width - (cols - 1) * gapFor(cols)) / cols);
}

export function defaultFill(kind: BlockKind): Fill {
  if (kind === 'image' || kind === 'gallery' || kind === 'buttons' || kind === 'divider' || kind === 'clip') return 'none';
  return 'card';
}

export function newId(): string {
  let id = 'b';
  while (id.length < 11) id += Math.floor(Math.random() * 36).toString(36);
  return id;
}

export function blankBlock(kind: BlockKind, over: Partial<AboutBlock> = {}): AboutBlock {
  return {
    id: newId(),
    kind,
    col: 1,
    row: 1,
    w: 1,
    h: defaultRows(kind),
    phone: 'full',
    fill: defaultFill(kind),
    accent: '',
    paint: '',
    ink: '',
    edge: '',
    tint: '',
    from: '',
    to: '',
    font: 'geist',
    align: 'left',
    href: '',
    title: '',
    sub: '',
    md: '',
    file: 0,
    bg: 0,
    label: '',
    link: '',
    socials: false,
    items: [],
    ...over
  };
}

function starterParts(kind: BlockKind): Partial<AboutBlock> {
  switch (kind) {
    case 'heading':
      return { title: 'my page', sub: 'what i do · when i stream' };
    case 'text':
      return { md: '' };
    case 'schedule':
      return { title: "when i'm on" };
    case 'stats':
      return { socials: true };
    default:
      return {};
  }
}

export function starterBlock(kind: BlockKind, cols: number): AboutBlock {
  return blankBlock(kind, { w: cols, ...starterParts(kind) });
}

export function httpUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > LINK_MAX) return null;
  try {
    const url = new URL(trimmed);
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !url.hostname || url.username || url.password) return null;
    return url.href.length <= LINK_MAX ? url.href : null;
  } catch {
    return null;
  }
}

export function cleanLink(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  return httpUrl(/^[a-z][a-z0-9+.-]*:/i.test(trimmed) ? trimmed : `https://${trimmed}`);
}

export function wireBlock(b: AboutBlock): AboutBlock {
  const { html: _html, ...rest } = b;
  return {
    ...rest,
    ...Object.fromEntries(COLOR_KEYS.map((k) => [k, cleanHex(b[k] ?? '') ?? ''])),
    href: cleanLink(b.href) ?? '',
    link: cleanLink(b.link) ?? '',
    items: b.items.slice(0, ITEMS_MAX).map((item) => ({ ...item, href: cleanLink(item.href) ?? '' }))
  };
}

export function phoneColumns(phone: Phone, pcols: number = PHONE_COLS): number {
  return phone === 'full' ? pcols : phone === 'half' ? 1 : 0;
}

export function isVideo(b: Pick<AboutBlock, 'kind' | 'file' | 'video'>): boolean {
  return b.file > 0 && (b.kind === 'clip' || (b.kind === 'image' && b.video === true));
}

export function fileSrc(name: string, id: number): string {
  return `/api/streamers/${encodeURIComponent(name)}/about-file/${id}`;
}

export function filesOf(blocks: readonly AboutBlock[]): number[] {
  return blocks.flatMap((b) => [b.file, b.bg, ...b.items.map((i) => i.file)]).filter((id) => id > 0);
}

export function compactCount(n: number): string {
  if (n < 1000) return String(n);
  if (n < 10_000) return `${(Math.floor(n / 100) / 10).toString()}K`;
  if (n < 1_000_000) return `${Math.floor(n / 1000)}K`;
  return `${(Math.floor(n / 100_000) / 10).toString()}M`;
}

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

export function joinedWord(iso: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${MONTHS[d.getMonth()]} '${String(d.getFullYear() % 100).padStart(2, '0')}`;
}

export const WEEKDAYS = ['mo', 'tu', 'we', 'th', 'fr', 'sa', 'su'] as const;

export function weekdaysOf(starts: readonly string[]): boolean[] {
  const on = WEEKDAYS.map(() => false);
  for (const iso of starts) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) continue;
    on[(d.getDay() + 6) % 7] = true;
  }
  return on;
}

export function dayNotes(b: Pick<AboutBlock, 'days'>): string[] {
  return WEEKDAYS.map((_, i) => b.days?.[i] ?? '');
}

export function hasNotes(b: Pick<AboutBlock, 'days'>): boolean {
  return dayNotes(b).some((n) => n.trim() !== '');
}

export function todayIndex(now: Date = new Date()): number {
  return (now.getDay() + 6) % 7;
}

export function dayStep(at: number, key: string): number | null {
  const n = WEEKDAYS.length;
  if (key === 'ArrowRight') return (at + 1) % n;
  if (key === 'ArrowLeft') return (at + n - 1) % n;
  if (key === 'Home') return 0;
  if (key === 'End') return n - 1;
  return null;
}

export type DayShows = 'day' | 'shared' | 'none';

export function dayShows(notes: readonly string[], day: number, md: string): DayShows {
  if (notes[day]?.trim()) return 'day';
  return md.trim() ? 'shared' : 'none';
}

export function withDay(b: Pick<AboutBlock, 'days'>, at: number, text: string): string[] {
  const notes = dayNotes(b);
  notes[at] = capLines(text, DAY_MAX);
  return notes.some((n) => n.trim() !== '') ? notes : [];
}

function escapeText(c: string): string {
  if (c === '&') return '&amp;';
  if (c === '<') return '&lt;';
  if (c === '>') return '&gt;';
  if (c === '"') return '&quot;';
  return c;
}

function escapeAll(s: string): string {
  let out = '';
  for (const c of s) out += escapeText(c);
  return out;
}

const PUNCT = '\\`*_{}[]()#+-.!~>|<&"\'';

function findClose(s: string, from: number, mark: string): number {
  let i = from;
  while (i < s.length) {
    if (s[i] === '\\') {
      i += 2;
      continue;
    }
    if (s.startsWith(mark, i)) {
      if (mark.length === 1 && s.startsWith(mark, i + 1)) {
        i += 2;
        continue;
      }
      return i;
    }
    i += 1;
  }
  return -1;
}

const WORD = /[\p{L}\p{N}]/u;
const isWord = (c: string | undefined) => c !== undefined && WORD.test(c);

const MARKS: readonly [string, string][] = [
  ['**', 'strong'],
  ['__', 'u'],
  ['~~', 's'],
  ['*', 'em'],
  ['_', 'em']
];

function emphasis(s: string, i: number, links: boolean): [string, number] | null {
  for (const [mark, tag] of MARKS) {
    if (!s.startsWith(mark, i)) continue;
    if (mark.length === 1 && s.startsWith(mark, i + 1)) continue;
    const start = i + mark.length;
    if (mark === '_' && isWord(s[i - 1])) return null;
    const end = findClose(s, start, mark);
    if (end < 0) return null;
    const inner = s.slice(start, end);
    if (!inner || /^\s/u.test(inner) || /\s$/u.test(inner)) return null;
    const after = end + mark.length;
    if (mark === '_' && isWord(s[after])) return null;
    return [`<${tag}>${inline(inner, links)}</${tag}>`, after];
  }
  return null;
}

function bracketLink(s: string, i: number, links: boolean): [string, number] | null {
  const close = findClose(s, i + 1, ']');
  if (close < 0 || s[close + 1] !== '(') return null;
  const end = s.indexOf(')', close + 1);
  if (end < 0) return null;
  const target = s.slice(close + 2, end).trim();
  const label = inline(s.slice(i + 1, close), false);
  const href = links ? httpUrl(target) : null;
  if (!href) return [label, end + 1];
  return [`<a href="${escapeAll(href)}">${label || escapeAll(href)}</a>`, end + 1];
}

function bareLink(s: string, i: number): [string, number] | null {
  const rest = s.slice(i);
  if (!rest.startsWith('https://') && !rest.startsWith('http://')) return null;
  if (isWord(s[i - 1])) return null;
  let end = rest.search(/[\s<>"]/u);
  if (end < 0) end = rest.length;
  while (end > 0 && ".,;:!?)'*_~".includes(rest[end - 1] ?? '')) end -= 1;
  const href = httpUrl(rest.slice(0, end));
  if (!href) return null;
  return [`<a href="${escapeAll(href)}">${escapeAll(rest.slice(0, end))}</a>`, i + end];
}

export function inline(s: string, links = true): string {
  let out = '';
  let i = 0;
  while (i < s.length) {
    const c = s[i] ?? '';
    if (c === '\\' && i + 1 < s.length && PUNCT.includes(s[i + 1] ?? '')) {
      out += escapeText(s[i + 1] ?? '');
      i += 2;
      continue;
    }
    const hit = c === '[' ? bracketLink(s, i, links) : c === '*' || c === '_' || c === '~' ? emphasis(s, i, links) : links && c === 'h' ? bareLink(s, i) : null;
    if (hit) {
      out += hit[0];
      i = hit[1];
      continue;
    }
    out += escapeText(c);
    i += 1;
  }
  return out;
}

type Open = { kind: 'p' | 'blockquote'; lines: string[] } | { kind: 'ul' | 'ol'; lines: string[] } | null;

function closeOpen(open: Open): string {
  if (!open) return '';
  if (open.kind === 'p') return `<p>${open.lines.join('<br>')}</p>`;
  if (open.kind === 'blockquote') return `<blockquote>${open.lines.join('<br>')}</blockquote>`;
  return `<${open.kind}>${open.lines.map((l) => `<li>${l}</li>`).join('')}</${open.kind}>`;
}

export function markdownToHtml(md: string): string {
  if (!md.trim()) return '';
  let out = '';
  let open: Open = null;
  const push = (kind: 'p' | 'blockquote' | 'ul' | 'ol', line: string) => {
    const cur: Open = open;
    if (cur && cur.kind === kind) {
      cur.lines.push(line);
      return;
    }
    out += closeOpen(cur);
    open = { kind, lines: [line] };
  };
  for (const raw of md.replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.trim();
    if (!line) {
      out += closeOpen(open);
      open = null;
      continue;
    }
    const head = /^(#{1,6}) +(.*)$/.exec(line);
    if (head && head[2]?.trim()) {
      out += closeOpen(open);
      open = null;
      const tag = (head[1] ?? '').length <= 2 ? 'h2' : 'h3';
      out += `<${tag}>${inline(head[2].trim())}</${tag}>`;
      continue;
    }
    const quote = /^> ?(.*)$/.exec(line);
    if (quote && quote[1]?.trim()) {
      push('blockquote', inline(quote[1].trim()));
      continue;
    }
    const bullet = /^[-*+] (.*)$/.exec(line);
    if (bullet && bullet[1]?.trim()) {
      push('ul', inline(bullet[1].trim()));
      continue;
    }
    const numbered = /^\d{1,3}[.)] (.*)$/.exec(line);
    if (numbered && numbered[1]?.trim()) {
      push('ol', inline(numbered[1].trim()));
      continue;
    }
    push('p', inline(line));
  }
  return out + closeOpen(open);
}

export function moved<T>(list: readonly T[], from: number, to: number): T[] {
  const next = [...list];
  if (from < 0 || from >= next.length) return next;
  const [item] = next.splice(from, 1);
  next.splice(Math.max(0, Math.min(next.length, to)), 0, item as T);
  return next;
}

export function isBlank(b: AboutBlock, socials: number): boolean {
  switch (b.kind) {
    case 'text':
    case 'quote':
      return !b.md.trim();
    case 'image':
    case 'clip':
    case 'sound':
      return b.file === 0;
    case 'gallery':
      return b.items.length === 0;
    case 'buttons':
      return !b.items.some((i) => i.label.trim());
    case 'socials':
      return socials === 0;
    case 'panel':
      return !b.title.trim() && !b.md.trim() && b.file === 0 && !b.label.trim();
    default:
      return false;
  }
}

export function kindWord(kind: BlockKind): string {
  return kind === 'buttons' ? 'links' : kind;
}

export function blockWord(b: AboutBlock): string {
  const first =
    b.md
      .split('\n')
      .find((l) => l.trim())
      ?.replace(/^[#>*\-+\d.)\s]+/, '')
      .replace(/[*_~[\]]/g, '') ?? '';
  const word = (WANTS[b.kind].title ? b.title : '') || first || b.items.find((i) => i.label)?.label || '';
  return word ? `${kindWord(b.kind)} · ${word.slice(0, 40)}` : kindWord(b.kind);
}

type HNode = string | { tag: string; href: string; kids: HNode[] };
type HEl = Exclude<HNode, string>;

const VOID_TAGS = new Set(['br', 'img', 'hr', 'meta', 'link', 'input', 'wbr']);
const SKIP_TAGS = new Set(['script', 'style', 'template', 'head', 'title']);
const BLOCK_TAGS = new Set([
  'p',
  'div',
  'section',
  'article',
  'header',
  'footer',
  'main',
  'aside',
  'pre',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'ul',
  'ol',
  'li',
  'blockquote',
  'table',
  'tr',
  'figure'
]);
const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+[0-9]*);/gi, (all, code: string) => {
    const c = code.toLowerCase();
    if (c.startsWith('#x')) return String.fromCodePoint(Number.parseInt(c.slice(2), 16) || 32);
    if (c.startsWith('#')) return String.fromCodePoint(Number.parseInt(c.slice(1), 10) || 32);
    return ENTITIES[c] ?? all;
  });
}

function parseHtml(html: string): HNode[] {
  const root: HEl = { tag: '#root', href: '', kids: [] };
  const stack: HEl[] = [root];
  let skip = 0;
  const re = /<!--[\s\S]*?-->|<(\/?)([a-zA-Z][a-zA-Z0-9]*)([^>]*)>|([^<]+|<)/g;
  for (let m = re.exec(html); m; m = re.exec(html)) {
    const top = stack[stack.length - 1] ?? root;
    if (m[4] !== undefined) {
      if (!skip) top.kids.push(decodeEntities(m[4]));
      continue;
    }
    if (!m[2]) continue;
    const tag = m[2].toLowerCase();
    if (SKIP_TAGS.has(tag)) {
      skip = Math.max(0, skip + (m[1] ? -1 : 1));
      continue;
    }
    if (skip) continue;
    if (m[1]) {
      const at = stack.map((n) => n.tag).lastIndexOf(tag);
      if (at > 0) stack.length = at;
      continue;
    }
    const href = /href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(m[3] ?? '');
    const el: HEl = { tag, href: decodeEntities(href?.[1] ?? href?.[2] ?? href?.[3] ?? ''), kids: [] };
    top.kids.push(el);
    if (!VOID_TAGS.has(tag) && !/\/\s*$/.test(m[3] ?? '')) stack.push(el);
  }
  return root.kids;
}

const MD_MARKS: Record<string, string> = { b: '**', strong: '**', i: '*', em: '*', u: '__', s: '~~', strike: '~~', del: '~~' };

function wrapMark(mark: string, inner: string): string {
  const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(inner);
  if (!m || !m[2]) return inner;
  return `${m[1]}${mark}${m[2]}${mark}${m[3]}`;
}

function inlineMd(nodes: HNode[]): string {
  let out = '';
  for (const n of nodes) {
    if (typeof n === 'string') {
      out += n
        .replace(/\u200b/g, '')
        .replace(/\u00a0/g, ' ')
        .replace(/[\t\n\r]+/g, ' ');
      continue;
    }
    if (n.tag === 'br') {
      out += '\n';
      continue;
    }
    const inner = inlineMd(n.kids);
    const mark = MD_MARKS[n.tag];
    if (mark) out += wrapMark(mark, inner);
    else if (n.tag === 'a') {
      const href = httpUrl(n.href);
      out += href && inner.trim() ? `[${inner.trim()}](${href})` : inner;
    } else if (BLOCK_TAGS.has(n.tag)) out += ` ${inner} `;
    else out += inner;
  }
  return out;
}

type MdBlock = { kind: 'p' | 'h2' | 'h3' | 'ul' | 'ol' | 'quote'; lines: string[] };

function linesOf(s: string): string[] {
  return s
    .split('\n')
    .map((l) => l.replace(/ {2,}/g, ' ').trim())
    .filter(Boolean);
}

function mdBlocks(nodes: HNode[], out: MdBlock[]): MdBlock[] {
  let run: HNode[] = [];
  const flush = () => {
    const lines = linesOf(inlineMd(run));
    if (lines.length) out.push({ kind: 'p', lines });
    run = [];
  };
  for (const n of nodes) {
    if (typeof n === 'string' || !BLOCK_TAGS.has(n.tag)) {
      run.push(n);
      continue;
    }
    flush();
    if (n.tag === 'ul' || n.tag === 'ol') {
      const lines = n.kids.flatMap((k) => (typeof k !== 'string' && k.tag === 'li' ? [linesOf(inlineMd(k.kids)).join(' ')] : linesOf(inlineMd([k]))));
      const items = lines.filter(Boolean);
      if (items.length) out.push({ kind: n.tag, lines: items });
    } else if (/^h[1-6]$/.test(n.tag)) {
      const text = linesOf(inlineMd(n.kids)).join(' ');
      if (text) out.push({ kind: Number(n.tag[1]) <= 2 ? 'h2' : 'h3', lines: [text] });
    } else if (n.tag === 'blockquote') {
      const lines = linesOf(inlineMd(n.kids));
      if (lines.length) out.push({ kind: 'quote', lines });
    } else if (n.kids.some((k) => typeof k !== 'string' && BLOCK_TAGS.has(k.tag))) mdBlocks(n.kids, out);
    else {
      const lines = linesOf(inlineMd(n.kids));
      if (lines.length) out.push({ kind: 'p', lines });
    }
  }
  flush();
  return out;
}

export function htmlToMarkdown(html: string): string {
  return mdBlocks(parseHtml(html), [])
    .map((b) => {
      if (b.kind === 'h2') return `## ${b.lines[0]}`;
      if (b.kind === 'h3') return `### ${b.lines[0]}`;
      if (b.kind === 'ul') return b.lines.map((l) => `- ${l}`).join('\n');
      if (b.kind === 'ol') return b.lines.map((l, i) => `${i + 1}. ${l}`).join('\n');
      if (b.kind === 'quote') return b.lines.map((l) => `> ${l}`).join('\n');
      return b.lines.join('\n');
    })
    .join('\n\n');
}

export function boldHeads(md: string): string {
  const out: string[] = [];
  for (const raw of md.replace(/\r\n?/g, '\n').split('\n')) {
    const head = /^\s*#{1,6} +(.*\S)\s*$/.exec(raw);
    if (!head) {
      out.push(raw);
      continue;
    }
    const text = (head[1] ?? '').replace(/^\*\*(.+)\*\*$/, '$1');
    if (out.length && out[out.length - 1]?.trim()) out.push('');
    out.push(`**${text}**`, '');
  }
  return out
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/^\n+|\n+$/g, '');
}

export function capLines(s: string, max: number): string {
  return [...s.replace(/\r\n?/g, '\n').replace(/\t/g, ' ')].slice(0, max).join('');
}

export function capText(s: string, max: number): string {
  return [...s.replace(/[\r\n]+/g, ' ')].slice(0, max).join('');
}
