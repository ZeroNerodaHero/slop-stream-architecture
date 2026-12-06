import type { ChatVideo } from './chat-video.ts';

export interface Sender {
  from: string;
  avatar: number | null;
  at: number;
}

export type MediaItem = ({ kind: 'picture'; id: string } | { kind: 'video'; video: ChatVideo }) & { sender?: Sender };

export interface MediaLine {
  from: string;
  avatar?: number | null;
  at: number;
  images?: readonly string[] | null;
  video?: ChatVideo | null;
  call?: unknown;
}

export function mediaKey(item: MediaItem): string {
  return item.kind === 'picture' ? pictureKey(item.id) : videoKey(item.video.id);
}

export const pictureKey = (id: string) => `p:${id}`;
export const videoKey = (id: string) => `v:${id}`;

export function galleryOf(lines: readonly MediaLine[]): MediaItem[] {
  const out: MediaItem[] = [];
  const seen = new Set<string>();
  const add = (item: MediaItem) => {
    const key = mediaKey(item);
    if (seen.has(key)) return;
    seen.add(key);
    out.push(item);
  };
  for (const line of lines) {
    if (line.call) continue;
    const sender = { from: line.from, avatar: line.avatar ?? null, at: line.at };
    for (const id of line.images ?? []) add({ kind: 'picture', id, sender });
    if (line.video) add({ kind: 'video', video: line.video, sender });
  }
  return out;
}

export function stepIn(items: readonly MediaItem[], key: string, by: number): string | null {
  if (items.length === 0) return null;
  const at = items.findIndex((item) => mediaKey(item) === key);
  if (at < 0) return null;
  const next = items[(at + by + items.length) % items.length];
  return next ? mediaKey(next) : null;
}
