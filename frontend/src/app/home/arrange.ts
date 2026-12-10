export const HOME_WALL = 6;
export const JUST_STARTED = 8;
export const FRESH_MINUTES = 15;

type Named = { name: string };
type Viewers = (name: string) => number | null;

export function byViewers<T extends Named>(list: readonly T[], viewersOf: Viewers): T[] {
  return list
    .map((item, at) => ({ item, at, viewers: viewersOf(item.name) ?? 0 }))
    .sort((a, b) => b.viewers - a.viewers || a.at - b.at)
    .map(({ item }) => item);
}

export type TileSize = 'solo' | 'lead' | 'tall' | 'large' | 'stack' | 'wide' | 'medium' | 'small';

export function tileSize(rank: number, total: number): TileSize {
  if (rank === 1) return total === 1 ? 'solo' : 'lead';
  if (rank <= 3) return total === 2 ? 'tall' : 'large';
  if (rank <= 6) return 'medium';
  return 'small';
}

export interface Tile<T> {
  stream: T;
  rank: number;
  viewers: number;
  share: number;
  size: TileSize;
}

export function mosaic<T extends Named>(list: readonly T[], viewersOf: Viewers): Tile<T>[] {
  const ranked = byViewers(list, viewersOf);
  const total = ranked.reduce((sum, stream) => sum + (viewersOf(stream.name) ?? 0), 0);
  return ranked.map((stream, at) => {
    const viewers = viewersOf(stream.name) ?? 0;
    return { stream, rank: at + 1, viewers, share: total > 0 ? viewers / total : 0, size: tileSize(at + 1, ranked.length) };
  });
}

export function wallSize(rank: number, total: number): TileSize {
  if (rank === 1) return total === 1 ? 'solo' : 'lead';
  if (total === 2) return 'tall';
  if (total === 4) return 'stack';
  if (rank <= 3) return 'large';
  return total === 5 ? 'wide' : 'medium';
}

export function wall<T extends Named>(list: readonly T[], viewersOf: Viewers, cap = HOME_WALL): Tile<T>[] {
  const tiles = mosaic(list, viewersOf).slice(0, cap);
  return tiles.map((tile) => ({ ...tile, size: wallSize(tile.rank, tiles.length) }));
}

export function oddLast(rank: number, total: number): boolean {
  return total > 1 && rank === total && (total - 1) % 2 === 1;
}

function startedAt(stream: { since: string | null }): number {
  return stream.since ? Date.parse(stream.since) : Number.NaN;
}

export function justStarted<T extends { since: string | null }>(list: readonly T[], limit = JUST_STARTED): T[] {
  return list
    .filter((stream) => Number.isFinite(startedAt(stream)))
    .sort((a, b) => startedAt(b) - startedAt(a))
    .slice(0, limit);
}

export function freshCount(list: readonly { since: string | null }[], now: number, minutes = FRESH_MINUTES): number {
  return list.filter((stream) => {
    const at = startedAt(stream);
    return Number.isFinite(at) && now - at <= minutes * 60_000;
  }).length;
}

export function uptime(iso: string | null, now: number): string {
  if (!iso) return '';
  const mins = Math.max(0, Math.floor((now - Date.parse(iso)) / 60_000));
  if (mins < 1) return 'now';
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ${String(mins % 60).padStart(2, '0')}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

type Grouped = { name: string; members: number; live?: string[] };
type Joined = Grouped & { favorite?: boolean; joined_at?: number | null; created_at?: number };

export function liveCount(group: { live?: string[] }): number {
  return group.live?.length ?? 0;
}

export function featuredGroup<G extends Grouped>(groups: readonly G[]): G | null {
  let best: G | null = null;
  for (const group of groups) {
    if (!best) {
      best = group;
      continue;
    }
    const more = liveCount(group) - liveCount(best);
    if (more > 0 || (more === 0 && group.members > best.members)) best = group;
  }
  return best;
}

export function liveInGroups<S extends Named, G extends Grouped>(groups: readonly G[], streams: readonly S[]): { stream: S; group: G }[] {
  const groupOf = new Map<string, G>();
  for (const group of groups) for (const name of group.live ?? []) if (!groupOf.has(name)) groupOf.set(name, group);
  const found: { stream: S; group: G }[] = [];
  for (const stream of streams) {
    const group = groupOf.get(stream.name);
    if (group) found.push({ stream, group });
  }
  return found;
}

export function liveOf<S extends Named>(group: { live?: string[] }, streams: readonly S[]): S[] {
  const names = new Set(group.live ?? []);
  return streams.filter((stream) => names.has(stream.name));
}

export type GroupSort = 'members' | 'recent' | 'oldest';

export const GROUP_SORTS: readonly { id: GroupSort; label: string }[] = [
  { id: 'members', label: 'most members' },
  { id: 'recent', label: 'recently joined' },
  { id: 'oldest', label: 'oldest joined' }
];

export function joinedAt(group: Joined): number {
  return group.joined_at ?? group.created_at ?? 0;
}

export function favoritesFirst<G extends { favorite?: boolean }>(groups: readonly G[]): G[] {
  return [...groups].sort((a, b) => Number(!!b.favorite) - Number(!!a.favorite));
}

export function favoritesInOrder<G extends Named & { favorite?: boolean }>(groups: readonly G[], rank: ReadonlyMap<string, number>): G[] {
  const at = (g: G) => rank.get(g.name) ?? Number.MAX_SAFE_INTEGER;
  return [...groups].sort((a, b) => Number(!!b.favorite) - Number(!!a.favorite) || at(a) - at(b));
}

export function sortGroups<G extends Joined>(groups: readonly G[], sort: GroupSort): G[] {
  const order = (a: G, b: G) => (sort === 'members' ? b.members - a.members : sort === 'recent' ? joinedAt(b) - joinedAt(a) : joinedAt(a) - joinedAt(b));
  return [...groups].sort((a, b) => Number(!!b.favorite) - Number(!!a.favorite) || order(a, b));
}
