export const UNREAD_CAP = 99;

export interface RoomNote {
  kind: string;
  read: boolean;
  room?: string | null;
}

export type Mutes = ReadonlyMap<string, readonly string[]>;

export function unreadText(count: number): string {
  return count > UNREAD_CAP ? `${UNREAD_CAP}+` : String(count);
}

export function unreadLabel(count: number): string {
  return `${count} unread`;
}

export function groupUnread(notes: readonly RoomNote[], mutes: Mutes): Map<string, number> {
  const counts = new Map<string, number>();
  for (const note of notes) {
    if (note.read || (note.kind !== 'chat' && note.kind !== 'mention') || !note.room) continue;
    const cut = note.room.indexOf('/');
    if (cut <= 0) continue;
    const server = note.room.slice(0, cut);
    if (mutes.get(server)?.includes(note.room.slice(cut + 1))) continue;
    counts.set(server, (counts.get(server) ?? 0) + 1);
  }
  return counts;
}

export function mutesOf(
  servers: readonly { name: string; muted?: readonly string[] }[],
  room?: { name: string; muted?: readonly string[] } | null
): Map<string, readonly string[]> {
  const mutes = new Map<string, readonly string[]>();
  for (const server of servers) if (server.muted?.length) mutes.set(server.name, server.muted);
  if (room?.muted) mutes.set(room.name, room.muted);
  return mutes;
}

export function dmUnread(dms: readonly { name: string; unread: number }[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const dm of dms) if (dm.unread > 0) counts.set(dm.name, dm.unread);
  return counts;
}
