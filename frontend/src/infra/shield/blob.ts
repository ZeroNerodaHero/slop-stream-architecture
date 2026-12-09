import { type Bytes, b64u, cat, enc, L, random, toHex, uuid16 } from './codec.ts';
import type { MediaRef, Mime } from './inner.ts';
import { digest, gcmOpen, gcmSeal } from './primitives.ts';
import type { MediaKind } from './token.ts';

const KIND_MIMES: Record<MediaKind, readonly Mime[]> = {
  image: ['image/webp', 'image/jpeg', 'image/png', 'image/gif'],
  poster: ['image/webp', 'image/jpeg', 'image/png'],
  preview: ['image/webp', 'image/jpeg', 'image/png', 'image/gif'],
  video: ['video/mp4', 'video/webm'],
  audio: ['audio/webm', 'audio/ogg', 'audio/mp4']
};

export const CAPS: Record<MediaKind, number> = {
  image: 1024 * 1024,
  poster: 256 * 1024,
  preview: 256 * 1024,
  video: 10 * 1024 * 1024,
  audio: 2 * 1024 * 1024
};

export const mimeFits = (kind: MediaKind, mime: string): mime is Mime => (KIND_MIMES[kind] as readonly string[]).includes(mime);

export const blobAad = (id: string, kind: MediaKind): Bytes => cat(enc(L('nodentity/shield/v1/blob')), enc(uuid16(id)), enc(L(kind)));

export type Sealed = { ct: Bytes; key: Bytes; iv: Bytes; sha256: string };

export async function sealBlob(id: string, kind: MediaKind, plain: Uint8Array): Promise<Sealed> {
  const key = random(32);
  const iv = random(12);
  const ct = await gcmSeal(key, iv, plain, blobAad(id, kind));
  return { ct, key, iv, sha256: toHex(digest(plain)) };
}

export async function openBlob(ref: Pick<MediaRef, 'id' | 'key' | 'iv'>, kind: MediaKind, ct: Uint8Array): Promise<Bytes> {
  const key = b64u.decode(ref.key);
  const iv = b64u.decode(ref.iv);
  if (key.length !== 32 || iv.length !== 12) throw new Error('bad media key');
  return gcmOpen(key, iv, ct, blobAad(ref.id, kind));
}

export function safeHttps(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' && !!url.hostname ? url.href : null;
  } catch {
    return null;
  }
}

export const safeColor = (raw: unknown): string | undefined => (typeof raw === 'string' && /^#[0-9a-f]{6}$/.test(raw) ? raw : undefined);
