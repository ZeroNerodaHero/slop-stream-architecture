export const MIMES = ['image/webp', 'image/jpeg', 'image/png', 'image/gif', 'video/mp4', 'video/webm', 'audio/webm', 'audio/ogg', 'audio/mp4'] as const;
export type Mime = (typeof MIMES)[number];

export type MediaRef = { id: string; key: string; iv: string; sha256: string; mime: Mime; bytes: number; w?: number; h?: number; token: string };
export type EmbedCard = { url: string; site?: string; title?: string; description?: string; color?: string; image?: MediaRef };
export type SealedPart = { ref: MediaRef; kind: 'image' | 'video' | 'poster' | 'audio' | 'preview' };
export type SealedMedia = { place: string; from: string; parts: Record<string, SealedPart> };

export type Inner = {
  v: 1;
  kind: 'text' | 'control';
  text: string;
  mentions: string[];
  reply: { id: number | string } | null;
  images: MediaRef[];
  video: (MediaRef & { poster: MediaRef | null; duration_ms: number; w: number; h: number }) | null;
  audio: (MediaRef & { duration_ms: number; peaks: number[] }) | null;
  embed: EmbedCard | null;
  control?: { shield: 'on' | 'off' };
};

export const MAX_MENTIONS = 20;
export const MAX_IMAGES = 10;
export const MAX_PEAKS = 256;
const MAX_TEXT_BYTES = 8 * 1024;

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const isStr = (x: unknown, max: number): x is string => typeof x === 'string' && x.length <= max;
const isNat = (x: unknown, max = Number.MAX_SAFE_INTEGER): x is number => typeof x === 'number' && Number.isInteger(x) && x >= 0 && x <= max;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const B64U = /^[A-Za-z0-9_-]+$/;

const mediaRef = (x: unknown): MediaRef | null => {
  if (!isObj(x)) return null;
  const { id, key, iv, sha256, mime, bytes, w, h, token } = x;
  if (!isStr(id, 36) || !UUID.test(id)) return null;
  if (!isStr(key, 43) || key.length !== 43 || !B64U.test(key)) return null;
  if (!isStr(iv, 16) || iv.length !== 16 || !B64U.test(iv)) return null;
  if (!isStr(sha256, 64) || !/^[0-9a-f]{64}$/.test(sha256)) return null;
  if (typeof mime !== 'string' || !(MIMES as readonly string[]).includes(mime)) return null;
  if (!isNat(bytes, 16 * 1024 * 1024) || !isStr(token, 2048)) return null;
  if (w !== undefined && !isNat(w, 16384)) return null;
  if (h !== undefined && !isNat(h, 16384)) return null;
  return { id, key, iv, sha256, mime: mime as Mime, bytes, token, ...(w === undefined ? {} : { w }), ...(h === undefined ? {} : { h }) };
};

export const embedCard = (x: unknown): EmbedCard | null => {
  if (!isObj(x) || !isStr(x.url, 2048)) return null;
  let url: URL;
  try {
    url = new URL(x.url);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  const card: EmbedCard = { url: url.href };
  if (isStr(x.site, 200)) card.site = x.site;
  if (isStr(x.title, 300)) card.title = x.title;
  if (isStr(x.description, 1000)) card.description = x.description;
  if (typeof x.color === 'string' && /^#[0-9a-f]{6}$/.test(x.color)) card.color = x.color;
  if (x.image !== undefined) {
    const image = mediaRef(x.image);
    if (image && image.mime.startsWith('image/')) card.image = image;
  }
  return card;
};

export const parseInner = (raw: unknown): Inner | null => {
  if (!isObj(raw) || raw.v !== 1) return null;
  const kind = raw.kind;
  if (kind !== 'text' && kind !== 'control') return null;
  if (!isStr(raw.text, MAX_TEXT_BYTES)) return null;
  if (!Array.isArray(raw.mentions) || raw.mentions.length > MAX_MENTIONS || !raw.mentions.every((m) => isStr(m, 32))) return null;
  let reply: Inner['reply'] = null;
  if (raw.reply !== null && raw.reply !== undefined) {
    if (!isObj(raw.reply)) return null;
    const id = raw.reply.id;
    if (!(isNat(id) || (typeof id === 'string' && /^s\d{1,19}$/.test(id)))) return null;
    reply = { id };
  }
  if (!Array.isArray(raw.images) || raw.images.length > MAX_IMAGES) return null;
  const images = raw.images.map(mediaRef);
  if (images.some((i) => !i || !i.mime.startsWith('image/'))) return null;
  let video: Inner['video'] = null;
  if (raw.video !== null && raw.video !== undefined) {
    const v = raw.video;
    const ref = mediaRef(v);
    if (!ref || !isObj(v) || !ref.mime.startsWith('video/') || !isNat(v.duration_ms) || !isNat(v.w, 16384) || !isNat(v.h, 16384)) return null;
    const poster = v.poster === null || v.poster === undefined ? null : mediaRef(v.poster);
    if (v.poster && (!poster || !poster.mime.startsWith('image/'))) return null;
    video = { ...ref, poster, duration_ms: v.duration_ms, w: v.w, h: v.h };
  }
  let audio: Inner['audio'] = null;
  if (raw.audio !== null && raw.audio !== undefined) {
    const a = raw.audio;
    const ref = mediaRef(a);
    if (!ref || !isObj(a) || !ref.mime.startsWith('audio/') || !isNat(a.duration_ms)) return null;
    if (!Array.isArray(a.peaks) || a.peaks.length > MAX_PEAKS || !a.peaks.every((p) => typeof p === 'number' && Number.isFinite(p))) return null;
    audio = { ...ref, duration_ms: a.duration_ms, peaks: a.peaks as number[] };
  }
  let embed: EmbedCard | null = null;
  if (raw.embed !== null && raw.embed !== undefined) embed = embedCard(raw.embed);
  const inner: Inner = { v: 1, kind, text: raw.text, mentions: raw.mentions as string[], reply, images: images as MediaRef[], video, audio, embed };
  if (kind === 'control') {
    if (!isObj(raw.control) || (raw.control.shield !== 'on' && raw.control.shield !== 'off')) return null;
    inner.control = { shield: raw.control.shield };
  }
  return inner;
};

export const textInner = (text: string, extra: Partial<Omit<Inner, 'v' | 'kind' | 'text'>> = {}): Inner => ({
  v: 1,
  kind: 'text',
  text,
  mentions: [],
  reply: null,
  images: [],
  video: null,
  audio: null,
  embed: null,
  ...extra
});

export const controlInner = (shield: 'on' | 'off'): Inner => ({ ...textInner(''), kind: 'control', control: { shield } });
