import { ApiError } from '@/infra/api';
import { shieldConfigAtom } from '@/infra/atoms/shield-state';
import { readVideo } from '@/infra/chat-video';
import { compressChatImage } from '@/infra/picture';
import type { SealedOpen } from '@/infra/sealed-urls';
import { CAPS, mimeFits, openBlob, safeHttps, sealBlob } from '@/infra/shield/blob';
import { b64u, toHex } from '@/infra/shield/codec';
import { type EmbedCard, embedCard, type Inner, MAX_PEAKS, type MediaRef, type SealedPart } from '@/infra/shield/inner';
import { digest } from '@/infra/shield/primitives';
import { type MediaKind, readToken, verifyToken } from '@/infra/shield/token';
import { store } from '@/infra/store';

type Progress = (sent: number) => void;
type Meta = { w?: number; h?: number; duration_ms?: number };
type Part = { bytes: Uint8Array; mime: string; token: string };
type Checked = Part & { meta: Meta; poster: Part | null };

const UNCHECKED = "media couldn't be checked";
const OFFLINE = 'could not reach the server';

const placeQuery = (place: string) => `place=${encodeURIComponent(place)}`;

async function failOf(res: Response): Promise<never> {
  const data: unknown = await res.json().catch(() => null);
  const said = data && typeof data === 'object' && 'error' in data ? String((data as { error: unknown }).error) : '';
  throw new ApiError(said || `http ${res.status}`, res.status, data);
}

async function post(path: string, body: Blob | string, type: string): Promise<Response> {
  try {
    return await fetch(path, { method: 'POST', headers: { 'content-type': type }, body, credentials: 'same-origin', cache: 'no-store' });
  } catch {
    throw new ApiError(OFFLINE, 0);
  }
}

const nat = (x: unknown): number | undefined => (typeof x === 'number' && Number.isInteger(x) && x > 0 ? x : undefined);

function metaOf(raw: FormDataEntryValue | null): Meta {
  if (typeof raw !== 'string') return {};
  try {
    const m = JSON.parse(raw) as Record<string, unknown>;
    return { w: nat(m.w), h: nat(m.h), duration_ms: nat(m.duration_ms) };
  } catch {
    return {};
  }
}

async function partOf(form: FormData, file: string, token: string): Promise<Part | null> {
  const blob = form.get(file);
  const tok = form.get(token);
  if (!(blob instanceof Blob) || typeof tok !== 'string') return null;
  return { bytes: new Uint8Array(await blob.arrayBuffer()), mime: blob.type.split(';')[0]!.trim(), token: tok };
}

async function check(kind: 'image' | 'video' | 'audio' | 'preview', body: Blob, place: string): Promise<Checked> {
  const path = kind === 'video' ? `/api/shield/media/check/video?${placeQuery(place)}` : `/api/shield/media/check?kind=${kind}&${placeQuery(place)}`;
  const res = await post(path, body, body.type || 'application/octet-stream');
  if (!res.ok) return failOf(res);
  const form = await res.formData().catch(() => null);
  const file = form && (await partOf(form, 'file', 'token'));
  if (!form || !file) throw new Error(UNCHECKED);
  const poster = kind === 'video' ? await partOf(form, 'poster', 'poster_token') : null;
  if (kind === 'video' && !poster) throw new Error(UNCHECKED);
  return { ...file, meta: metaOf(form.get('meta')), poster };
}

function upload(id: string, tid: string, ct: Uint8Array, onProgress?: Progress): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api/shield/blobs?id=${encodeURIComponent(id)}&token=${encodeURIComponent(tid)}`);
    xhr.setRequestHeader('content-type', 'application/octet-stream');
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && e.total > 0) onProgress?.(e.loaded / e.total);
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) return resolve();
      let said = '';
      try {
        said = String((JSON.parse(xhr.responseText) as { error?: unknown }).error ?? '');
      } catch {
        said = '';
      }
      reject(new ApiError(said || `http ${xhr.status}`, xhr.status));
    };
    xhr.onerror = () => reject(new ApiError(OFFLINE, 0));
    xhr.send(new Blob([ct as Uint8Array<ArrayBuffer>], { type: 'application/octet-stream' }));
  });
}

async function sealPart(part: Part, kind: MediaKind, meta: Meta, onProgress?: Progress): Promise<MediaRef> {
  const read = readToken(part.token);
  if (!read || read.claims.kind !== kind || !mimeFits(kind, part.mime) || part.bytes.length > CAPS[kind]) throw new Error(UNCHECKED);
  const { claims } = read;
  if (claims.mime !== part.mime || claims.bytes !== part.bytes.length) throw new Error(UNCHECKED);
  const id = crypto.randomUUID();
  const sealed = await sealBlob(id, kind, part.bytes);
  if (sealed.sha256 !== claims.sha256) throw new Error(UNCHECKED);
  await upload(id, claims.tid, sealed.ct, onProgress);
  const ref: MediaRef = { id, key: b64u.encode(sealed.key), iv: b64u.encode(sealed.iv), sha256: sealed.sha256, mime: part.mime, bytes: part.bytes.length, token: part.token };
  sealed.key.fill(0);
  if (meta.w) ref.w = meta.w;
  if (meta.h) ref.h = meta.h;
  return ref;
}

export async function sealPicture(file: Blob, place: string, onProgress?: Progress): Promise<MediaRef> {
  const small = await compressChatImage(file);
  const got = await check('image', small, place);
  return sealPart(got, 'image', got.meta, onProgress);
}

export async function sealVideo(file: File, place: string, onProgress?: Progress): Promise<NonNullable<Inner['video']>> {
  const { durationMs } = await readVideo(file);
  const got = await check('video', file, place);
  const poster = await sealPart(got.poster!, 'poster', {});
  const ref = await sealPart(got, 'video', got.meta, onProgress);
  return { ...ref, poster, duration_ms: got.meta.duration_ms ?? Math.round(durationMs), w: got.meta.w ?? 0, h: got.meta.h ?? 0 };
}

export async function sealVoice(blob: Blob, durationMs: number, peaks: readonly number[] | undefined, place: string, onProgress?: Progress): Promise<NonNullable<Inner['audio']>> {
  if (blob.size === 0) throw new Error('nothing was recorded');
  if (blob.size > CAPS.audio) throw new Error('voice message too big. 2 mb at most');
  const got = await check('audio', blob, place);
  const ref = await sealPart(got, 'audio', {}, onProgress);
  const kept = (peaks ?? []).filter((p) => Number.isFinite(p)).slice(0, MAX_PEAKS);
  return { ...ref, duration_ms: got.meta.duration_ms ?? Math.round(durationMs), peaks: kept };
}

export async function unfurlCard(url: string, place: string): Promise<EmbedCard | null> {
  const href = safeHttps(url);
  if (!href) return null;
  const res = await post('/api/shield/unfurl', JSON.stringify({ url: href, place }), 'application/json');
  if (res.status === 204 || !res.ok) return null;
  const form = await res.formData().catch(() => null);
  const raw = form?.get('card');
  if (!form || typeof raw !== 'string') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const card = embedCard(parsed);
  if (!card || (!card.title && !card.description)) return null;
  const out: EmbedCard = { ...card };
  delete out.image;
  const image = await partOf(form, 'image', 'image_token');
  if (image) {
    const ref = await sealPart(image, 'preview', {}).catch(() => null);
    if (ref) out.image = ref;
  }
  return out;
}

export async function openPart({ ref, kind }: SealedPart, at: string, from: string): Promise<SealedOpen> {
  const bad: SealedOpen = { state: 'bad' };
  if (!mimeFits(kind, ref.mime) || ref.bytes > CAPS[kind]) return bad;
  let res: Response;
  try {
    res = await fetch(`/api/shield/blobs/${encodeURIComponent(ref.id)}`, { credentials: 'same-origin', cache: 'no-store' });
  } catch {
    return bad;
  }
  if (res.status === 410) return { state: 'removed' };
  if (!res.ok) return bad;
  const ct = new Uint8Array(await res.arrayBuffer());
  if (ct.length !== ref.bytes + 16) return bad;
  let plain: Uint8Array;
  try {
    plain = await openBlob(ref, kind, ct);
  } catch {
    return bad;
  }
  const sha = toHex(digest(plain));
  if (sha !== ref.sha256 || plain.length !== ref.bytes) return bad;
  const keys = store.get(shieldConfigAtom)?.moderation_keys ?? [];
  const verdict = verifyToken(ref.token, keys, { place: at, uploader: from, sha256: sha, bytes: plain.length, mime: ref.mime, kind });
  if (!verdict.ok) return bad;
  const url = URL.createObjectURL(new Blob([plain as Uint8Array<ArrayBuffer>], { type: ref.mime }));
  return { state: 'ok', url, sensitive: verdict.claims.nsfw || verdict.claims.graphic };
}
