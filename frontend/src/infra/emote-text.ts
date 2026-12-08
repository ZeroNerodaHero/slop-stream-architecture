export interface EmoteBadge {
  name: string;
  badge: string;
  color: string;
  icon?: number | null;
  title?: string | null;
  text_color?: string | null;
}

export interface Emote {
  id: string;
  name: string;
  group: string;
  by?: string | null;
  badge?: EmoteBadge | null;
}

export interface EmoteCardWords {
  name: string;
  group: string | null;
  href: string | null;
}

export function emoteCardWords(name: string, info: Emote | null | undefined): EmoteCardWords {
  const group = info?.group ?? null;
  return {
    name: `:${info?.name ?? name}:`,
    group,
    href: group ? `/groups/${encodeURIComponent(group)}` : null
  };
}

export function emotePickerEmpty(group: string | null | undefined): string {
  return group ? 'your primary group has no emotes' : 'set a primary group to use emotes';
}

export interface GroupEmote {
  id: string;
  name: string;
  by: string | null;
  at: number;
}

export const EMOTE_NAME = /^[a-z0-9_]{2,32}$/;
export const EMOTE_NAME_RULE = '2 to 32 of a-z 0-9 _';
export const MAX_EMOTES = 50;
export const MAX_ONLY_EMOTES = 27;

export type EmoteSlot = { kind: 'emote'; emote: GroupEmote } | { kind: 'add' } | { kind: 'empty' };

export const EMOTE_COLUMNS = 5;

export function rowsThatFit(height: number, width: number, gap: number, columns = EMOTE_COLUMNS): number {
  if (!(height > 0) || !(width > 0)) return 0;
  const side = (width - gap * (columns - 1)) / columns;
  if (!(side > 0)) return 0;
  return Math.max(0, Math.floor((height + gap) / (side + gap)));
}

export function emoteRows(count: number, max: number, canAdd: boolean, fit: number, columns = EMOTE_COLUMNS): number {
  const most = Math.ceil(max / columns);
  const shown = Math.min(count, max) + (canAdd && count < max ? 1 : 0);
  return Math.min(most, Math.max(1, fit, Math.ceil(shown / columns)));
}

export function emoteSlots(emotes: readonly GroupEmote[], max: number, canAdd: boolean, rows = Math.ceil(max / EMOTE_COLUMNS), columns = EMOTE_COLUMNS): EmoteSlot[] {
  const total = Math.min(max, rows * columns);
  const filled: EmoteSlot[] = emotes.slice(0, total).map((emote) => ({ kind: 'emote', emote }));
  const open = Math.max(0, total - filled.length);
  const add = canAdd && emotes.length < max;
  return [...filled, ...Array.from({ length: open }, (_, i): EmoteSlot => (i === 0 && add ? { kind: 'add' } : { kind: 'empty' }))];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN = /<:([a-z0-9_]{2,32}):([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})>/g;

export function isEmoteId(s: string): boolean {
  return s.length === 36 && UUID.test(s);
}

export function emoteSrc(id: string): string {
  return `/api/emotes/${encodeURIComponent(id.toLowerCase())}`;
}

export type EmotePart = string | { name: string; id: string };

export function splitEmotes(text: string): EmotePart[] {
  const parts: EmotePart[] = [];
  let at = 0;
  for (const m of text.matchAll(TOKEN)) {
    if (m.index > at) parts.push(text.slice(at, m.index));
    parts.push({ name: m[1] ?? '', id: (m[2] ?? '').toLowerCase() });
    at = m.index + m[0].length;
  }
  if (at < text.length) parts.push(text.slice(at));
  return parts;
}

export function emoteIds(text: string): string[] {
  return splitEmotes(text).flatMap((p) => (typeof p === 'string' ? [] : [p.id]));
}

export function plainEmotesBy(text: string, nameOf: (id: string) => string | undefined): string {
  if (!text.includes('<:')) return text;
  return splitEmotes(text)
    .map((p) => (typeof p === 'string' ? p : `:${nameOf(p.id) ?? p.name}:`))
    .join('');
}

export function tokensAsTyped(text: string): string {
  return text.includes('<:') ? text.replace(TOKEN, (_whole: string, name: string) => `:${name}:`) : text;
}

export function onlyEmotesBy(parts: readonly EmotePart[], gone: (id: string) => boolean): boolean {
  let n = 0;
  for (const p of parts) {
    if (typeof p === 'string') {
      if (p.trim()) return false;
    } else {
      if (gone(p.id)) return false;
      n += 1;
    }
  }
  return n > 0 && n <= MAX_ONLY_EMOTES;
}

export function emoteIdsByName(mine: readonly Emote[], picked: ReadonlyMap<string, string>): Map<string, string> {
  const byName = new Map<string, string>();
  for (const e of mine) if (!byName.has(e.name)) byName.set(e.name, e.id);
  for (const [name, id] of picked) if (mine.some((e) => e.id === id)) byName.set(name, id);
  return byName;
}

export function encodeEmotesBy(text: string, mine: readonly Emote[], picked: ReadonlyMap<string, string>): string {
  if (mine.length === 0 || !text.includes(':')) return text;
  const byName = emoteIdsByName(mine, picked);
  return text.replace(/(<?):([a-z0-9_]{2,32}):/g, (whole: string, lt: string, name: string) => {
    if (lt) return whole;
    const id = byName.get(name);
    return id ? `<:${name}:${id}>` : whole;
  });
}

export function emoteQueryAt(text: string, caret: number): { start: number; query: string } | null {
  const before = text.slice(0, caret);
  const m = /(^|[^a-z0-9_:<]):([a-z0-9_]{2,32})$/i.exec(before);
  if (!m) return null;
  const query = m[2] ?? '';
  return { start: caret - query.length - 1, query: query.toLowerCase() };
}

export function matchEmotes(mine: readonly Emote[], query: string, limit = 8): Emote[] {
  const starts = mine.filter((e) => e.name.startsWith(query));
  const holds = mine.filter((e) => !e.name.startsWith(query) && e.name.includes(query));
  return [...starts, ...holds].slice(0, limit);
}

export interface EmoteSection {
  group: string;
  emotes: Emote[];
}

export function emoteSections(mine: readonly Emote[], current?: string | null): EmoteSection[] {
  const by = new Map<string, Emote[]>();
  for (const e of mine) {
    const list = by.get(e.group);
    if (list) list.push(e);
    else by.set(e.group, [e]);
  }
  const groups = [...by.keys()];
  const first = current && by.has(current) ? [current, ...groups.filter((g) => g !== current)] : groups;
  return first.map((group) => ({ group, emotes: by.get(group) ?? [] }));
}

export function gridMove(sizes: readonly number[], at: number, key: string, cols: number): number {
  const rows: { start: number; len: number }[] = [];
  let total = 0;
  for (const size of sizes) {
    for (let i = 0; i < size; i += cols) rows.push({ start: total + i, len: Math.min(cols, size - i) });
    total += size;
  }
  if (total === 0) return 0;
  const here = Math.max(0, Math.min(at, total - 1));
  if (key === 'ArrowLeft') return Math.max(0, here - 1);
  if (key === 'ArrowRight') return Math.min(total - 1, here + 1);
  if (key === 'Home') return 0;
  if (key === 'End') return total - 1;
  if (key !== 'ArrowUp' && key !== 'ArrowDown') return here;
  const ri = rows.findIndex((r) => here >= r.start && here < r.start + r.len);
  const row = rows[ri];
  const next = rows[key === 'ArrowUp' ? ri - 1 : ri + 1];
  if (!row || !next) return here;
  return next.start + Math.min(here - row.start, next.len - 1);
}
