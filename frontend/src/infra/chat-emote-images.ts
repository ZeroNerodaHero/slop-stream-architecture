import { api } from '@/infra/api';
import { emoteUrlOk } from '@/infra/chat-source';
import { faceKey, paintFace } from '@/infra/generated-face';
import { AVATAR_SIZE } from '@/shared-components/avatar-data';

const KEEP = 300;
const cache = new Map<string, HTMLImageElement | 'loading' | 'bad'>();
const listeners = new Set<() => void>();

function readable(img: HTMLImageElement): boolean {
  try {
    const probe = document.createElement('canvas');
    probe.width = 1;
    probe.height = 1;
    const ctx = probe.getContext('2d');
    if (!ctx) return false;
    ctx.drawImage(img, 0, 0, 1, 1);
    ctx.getImageData(0, 0, 1, 1);
    return true;
  } catch {
    return false;
  }
}

function settle(url: string, value: HTMLImageElement | 'bad') {
  cache.set(url, value);
  for (const listener of listeners) listener();
}

function fetched(url: string): HTMLImageElement | 'loading' | 'bad' {
  const got = cache.get(url);
  if (got) return got;
  if (typeof Image === 'undefined') return 'bad';
  if (cache.size >= KEEP) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(url, 'loading');
  const img = new Image();
  img.crossOrigin = 'anonymous';
  img.referrerPolicy = 'no-referrer';
  img.decoding = 'async';
  img.onload = () => settle(url, img.naturalWidth > 0 && readable(img) ? img : 'bad');
  img.onerror = () => settle(url, 'bad');
  img.src = url;
  return 'loading';
}

export function emoteImage(url: string): HTMLImageElement | null {
  if (!emoteUrlOk(url)) return null;
  const got = fetched(url);
  return got instanceof HTMLImageElement ? got : null;
}

const drawn = new Map<string, HTMLCanvasElement | ImageBitmap>();

function drawnFace(name: string): HTMLCanvasElement | ImageBitmap | null {
  const key = faceKey(name);
  if (!key || typeof document === 'undefined') return null;
  const got = drawn.get(key);
  if (got) return got;
  const canvas = document.createElement('canvas');
  canvas.width = AVATAR_SIZE;
  canvas.height = AVATAR_SIZE;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  paintFace(ctx, key);
  if (drawn.size >= KEEP) {
    const oldest = drawn.keys().next().value;
    if (oldest !== undefined) drawn.delete(oldest);
  }
  drawn.set(key, canvas);
  if (typeof createImageBitmap === 'function') {
    void createImageBitmap(canvas)
      .then((face) => {
        if (drawn.get(key) === canvas) drawn.set(key, face);
        else face.close();
      })
      .catch(() => {});
  }
  return canvas;
}

export function faceImage(name: string, avatar: number | null): CanvasImageSource | null {
  if (avatar === null) return drawnFace(name);
  const got = fetched(api.avatarUrl(name, avatar));
  if (got === 'loading') return null;
  return got === 'bad' ? drawnFace(name) : got;
}

export function onEmoteImage(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
