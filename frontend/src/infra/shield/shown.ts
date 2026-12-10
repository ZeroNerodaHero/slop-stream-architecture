import type { ChatAudio } from '@/infra/chat-audio';
import type { ChatVideo } from '@/infra/chat-video';
import type { LinkEmbed } from '@/infra/link-embed';
import type { Inner, MediaRef, SealedMedia, SealedPart } from '@/infra/shield/inner';

export type ShownMedia = { images?: string[]; video?: ChatVideo; audio?: ChatAudio; embed?: LinkEmbed; sealedMedia?: SealedMedia };

export function mediaOf(inner: Inner, place: string | null, from: string): ShownMedia {
  const parts: Record<string, SealedPart> = {};
  const add = (ref: MediaRef, kind: SealedPart['kind']) => {
    parts[ref.id] = { ref, kind };
  };
  const out: ShownMedia = {};
  if (inner.images.length > 0) {
    for (const ref of inner.images) add(ref, 'image');
    out.images = inner.images.map((r) => r.id);
  }
  const v = inner.video;
  if (v?.poster) {
    add(v, 'video');
    add(v.poster, 'poster');
    out.video = { id: v.id, poster: v.poster.id, duration_ms: v.duration_ms || undefined, width: v.w || undefined, height: v.h || undefined, bytes: v.bytes };
  }
  if (inner.audio) {
    add(inner.audio, 'audio');
    out.audio = { id: inner.audio.id, duration_ms: inner.audio.duration_ms, ...(inner.audio.peaks.length > 0 ? { peaks: inner.audio.peaks } : {}) };
  }
  if (inner.embed) {
    const { url, site, title, description, color, image } = inner.embed;
    const card: LinkEmbed = { url, ...(site ? { site } : {}), ...(title ? { title } : {}), ...(description ? { description } : {}), ...(color ? { color } : {}) };
    if (image) {
      add(image, 'preview');
      card.image = { id: image.id, width: image.w || 1200, height: image.h || 630 };
    }
    out.embed = card;
  }
  if (place && Object.keys(parts).length > 0) out.sealedMedia = { place, from, parts } satisfies SealedMedia;
  return out;
}

export function blobsOf(inner: Inner): string[] {
  const ids = inner.images.map((r) => r.id);
  if (inner.video) ids.push(inner.video.id, ...(inner.video.poster ? [inner.video.poster.id] : []));
  if (inner.audio) ids.push(inner.audio.id);
  if (inner.embed?.image) ids.push(inner.embed.image.id);
  return ids;
}
