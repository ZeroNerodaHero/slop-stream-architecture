import { isAnimatedFile } from './animated.ts';
import { isHeic } from './heic.ts';

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PictureSpec {
  title: string;
  size: { width: number; height: number } | null;
  qualities: readonly number[];
  type?: 'image/png';
  max: number;
  stored?: { width: number; height: number; type: string };
  animates?: true;
}

export const EMOTE_PICTURE: PictureSpec = {
  title: 'a new emote',
  size: { width: 128, height: 128 },
  qualities: [1],
  type: 'image/png',
  max: 512 * 1024,
  stored: { width: 128, height: 128, type: 'image/webp' }
};

export const GROUP_ICON: PictureSpec = {
  title: "the group's picture",
  size: { width: 256, height: 256 },
  qualities: [0.85],
  max: 256 * 1024,
  animates: true
};

export const GROUP_BANNER: PictureSpec = {
  title: "the group's banner",
  size: { width: 2560, height: 640 },
  qualities: [0.8, 0.7, 0.6],
  max: 1024 * 1024,
  animates: true
};

export const AVATAR_PICTURE: PictureSpec = {
  title: 'your picture',
  size: { width: 256, height: 256 },
  qualities: [0.85],
  max: 256 * 1024,
  stored: { width: 96, height: 96, type: 'image/webp' },
  animates: true
};

export const THUMB_PICTURE: PictureSpec = {
  title: 'a thumbnail',
  size: { width: 960, height: 540 },
  qualities: [0.8, 0.7],
  max: 256 * 1024
};

export const OFFLINE_PICTURE: PictureSpec = {
  title: 'the offline picture',
  size: { width: 1920, height: 1080 },
  qualities: [0.8, 0.7, 0.6],
  max: 1024 * 1024
};

export const SCENE_PICTURE: PictureSpec = {
  title: 'a picture for the stream',
  size: null,
  qualities: [0.92, 0.85, 0.75, 0.6],
  max: 2 * 1024 * 1024
};

export function aspectOf(spec: PictureSpec): number | null {
  return spec.size ? spec.size.width / spec.size.height : null;
}

export const MAX_ZOOM = 4;

export function minSide(width: number, height: number): number {
  return Math.max(8, Math.min(width, height) * 0.02);
}

const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi);

function smallest(aspect: number | null, min: number): { w: number; h: number } {
  if (aspect === null) return { w: min, h: min };
  const w = Math.max(min, min * aspect);
  return { w, h: w / aspect };
}

export function centredRect(width: number, height: number, aspect: number | null): Rect {
  if (aspect === null) return { x: 0, y: 0, w: width, h: height };
  const w = Math.min(width, height * aspect);
  const h = w / aspect;
  return { x: (width - w) / 2, y: (height - h) / 2, w, h };
}

export function movedRect(rect: Rect, dx: number, dy: number, width: number, height: number): Rect {
  return { ...rect, x: clamp(rect.x + dx, 0, width - rect.w), y: clamp(rect.y + dy, 0, height - rect.h) };
}

export function scaleOf(rect: Rect, width: number, height: number): number {
  return Math.max(rect.w / width, rect.h / height);
}

export function zoomOf(rect: Rect, width: number, height: number): number {
  return 1 / scaleOf(rect, width, height);
}

export function minScale(width: number, height: number, aspect: number | null): number {
  const f = smallest(aspect, minSide(width, height));
  return Math.max(f.w / width, f.h / height, 1 / MAX_ZOOM);
}

export function maxZoom(width: number, height: number, aspect: number | null): number {
  return 1 / minScale(width, height, aspect);
}

export function scaledRect(rect: Rect, factor: number, aspect: number | null, width: number, height: number): Rect {
  const f = smallest(aspect, minSide(width, height));
  const most = Math.min(width / rect.w, height / rect.h);
  const least = Math.max(f.w / rect.w, f.h / rect.h, 1 / (MAX_ZOOM * scaleOf(rect, width, height)));
  const k = clamp(factor, Math.min(least, most), most);
  const w = rect.w * k;
  const h = rect.h * k;
  return movedRect({ x: rect.x + (rect.w - w) / 2, y: rect.y + (rect.h - h) / 2, w, h }, 0, 0, width, height);
}

export function zoomedRect(rect: Rect, zoom: number, aspect: number | null, width: number, height: number): Rect {
  return scaledRect(rect, zoomOf(rect, width, height) / zoom, aspect, width, height);
}

export function cornerRect(from: Rect, sx: number, sy: number, dx: number, dy: number, aspect: number | null, width: number, height: number): Rect {
  const ax = sx < 0 ? from.x + from.w : from.x;
  const ay = sy < 0 ? from.y + from.h : from.y;
  const roomW = sx < 0 ? ax : width - ax;
  const roomH = sy < 0 ? ay : height - ay;
  const f = smallest(aspect, minSide(width, height));
  let w = from.w + sx * dx;
  let h = from.h + sy * dy;
  if (aspect === null) {
    w = clamp(w, Math.min(f.w, roomW), roomW);
    h = clamp(h, Math.min(f.h, roomH), roomH);
    if (Math.max(w / width, h / height) < 1 / MAX_ZOOM) {
      const wide = roomW >= width / MAX_ZOOM && (w / width >= h / height || roomH < height / MAX_ZOOM);
      if (wide) w = width / MAX_ZOOM;
      else h = Math.min(roomH, height / MAX_ZOOM);
    }
  } else {
    if (Math.abs(dx) >= Math.abs(dy) * aspect) h = w / aspect;
    else w = h * aspect;
    const most = Math.min(roomW, roomH * aspect);
    const least = Math.max(f.w, Math.min(width, height * aspect) / MAX_ZOOM);
    w = clamp(w, Math.min(least, most), most);
    h = w / aspect;
  }
  return { x: sx < 0 ? ax - w : ax, y: sy < 0 ? ay - h : ay, w, h };
}

export type Turns = 0 | 1 | 2 | 3;

export function nextTurn(turns: Turns): Turns {
  return ((turns + 1) % 4) as Turns;
}

export function turnedSize(width: number, height: number, turns: Turns): { width: number; height: number } {
  return turns % 2 ? { width: height, height: width } : { width, height };
}

export function turnPoint(p: { x: number; y: number }, width: number, height: number, turns: Turns): { x: number; y: number } {
  let { x, y } = p;
  let [w, h] = [width, height];
  for (let i = 0; i < turns; i++) {
    [x, y] = [h - y, x];
    [w, h] = [h, w];
  }
  return { x, y };
}

export function turnRect(rect: Rect, width: number, height: number, turns: Turns): Rect {
  const a = turnPoint({ x: rect.x, y: rect.y }, width, height, turns);
  const b = turnPoint({ x: rect.x + rect.w, y: rect.y + rect.h }, width, height, turns);
  return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(b.x - a.x), h: Math.abs(b.y - a.y) };
}

export function sourceRect(rect: Rect, width: number, height: number, turns: Turns): Rect {
  const turned = turnedSize(width, height, turns);
  return turnRect(rect, turned.width, turned.height, ((4 - turns) % 4) as Turns);
}

export function rotatedCrop(rect: Rect, width: number, height: number, aspect: number | null): Rect {
  const turned = turnRect(rect, width, height, 1);
  const [nw, nh] = [height, width];
  if (aspect === null) return movedRect(turned, 0, 0, nw, nh);
  const zoom = clamp(zoomOf(rect, width, height), 1, maxZoom(nw, nh, aspect));
  const fit = centredRect(nw, nh, aspect);
  const w = fit.w / zoom;
  const h = w / aspect;
  const cx = turned.x + turned.w / 2;
  const cy = turned.y + turned.h / 2;
  return movedRect({ x: cx - w / 2, y: cy - h / 2, w, h }, 0, 0, nw, nh);
}

export function drawTransform(turns: Turns, width: number, height: number): [number, number, number, number, number, number] {
  if (turns === 1) return [0, 1, -1, 0, width, 0];
  if (turns === 2) return [-1, 0, 0, -1, width, height];
  if (turns === 3) return [0, -1, 1, 0, 0, height];
  return [1, 0, 0, 1, 0, 0];
}

export function isWhole(rect: Rect, width: number, height: number): boolean {
  return rect.x <= 0.5 && rect.y <= 0.5 && rect.x + rect.w >= width - 0.5 && rect.y + rect.h >= height - 0.5;
}

export function wholePixels(rect: Rect, width: number, height: number): Rect {
  const x = clamp(Math.round(rect.x), 0, width - 1);
  const y = clamp(Math.round(rect.y), 0, height - 1);
  return { x, y, w: clamp(Math.round(rect.w), 1, width - x), h: clamp(Math.round(rect.h), 1, height - y) };
}

export function outputSize(spec: PictureSpec, rect: Rect, width: number, height: number): { width: number; height: number } {
  if (spec.size) return spec.size;
  const r = wholePixels(rect, width, height);
  return { width: r.w, height: r.h };
}

export const KEPT_TYPES: readonly string[] = ['image/jpeg', 'image/png', 'image/webp'];

export function assetType(file: Blob): string {
  if (file.type === 'image/jpeg' || file.type === 'image/webp') return file.type;
  return file.type === 'image/png' || file.type === 'image/gif' ? 'image/png' : 'image/jpeg';
}

export function formatWord(type: string): string {
  return type === 'image/jpeg' ? 'jpeg' : type === 'image/webp' ? 'webp' : type === 'image/gif' ? 'gif' : 'png';
}

function drawScaled(source: CanvasImageSource, sx: number, sy: number, sw: number, sh: number, width: number, height: number, turns: Turns = 0): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('out of memory for that picture');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  const local = turnedSize(width, height, turns);
  ctx.setTransform(...drawTransform(turns, width, height));
  ctx.drawImage(source, sx, sy, sw, sh, 0, 0, local.width, local.height);
  return canvas;
}

export function releaseCanvas(canvas: HTMLCanvasElement): void {
  canvas.width = 0;
  canvas.height = 0;
}

export function drawPicture(picture: ImageBitmap, rect: Rect, width: number, height: number, turns: Turns = 0): HTMLCanvasElement {
  let source: CanvasImageSource = picture;
  let { x, y, w, h } = rect;
  const local = turnedSize(width, height, turns);
  while (w >= local.width * 2 && h >= local.height * 2) {
    const half = drawScaled(source, x, y, w, h, Math.round(w / 2), Math.round(h / 2));
    if (source instanceof HTMLCanvasElement) releaseCanvas(source);
    source = half;
    x = 0;
    y = 0;
    w = half.width;
    h = half.height;
  }
  const canvas = drawScaled(source, x, y, w, h, width, height, turns);
  if (source instanceof HTMLCanvasElement) releaseCanvas(source);
  return canvas;
}

export function encodeCanvas(canvas: HTMLCanvasElement, type: string, quality?: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('could not make the picture'))), type, quality);
  });
}

export async function cutPicture(picture: ImageBitmap, rect: Rect, width: number, height: number, type: string, quality?: number, turns: Turns = 0): Promise<Blob> {
  const canvas = drawPicture(picture, rect, width, height, turns);
  try {
    return await encodeCanvas(canvas, type, quality);
  } finally {
    releaseCanvas(canvas);
  }
}

export const UNREADABLE_PICTURE = "can't read that picture";
export const UNREADABLE_HEIC = "can't open that iphone photo";

async function viaImage(file: Blob): Promise<ImageBitmap> {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    return await createImageBitmap(img);
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function viaHeic(file: Blob): Promise<ImageBitmap> {
  const { decodeHeic } = await import('./heic-decode.ts');
  const pixels = await decodeHeic(file);
  return createImageBitmap(new ImageData(pixels.data, pixels.width, pixels.height));
}

export async function openPicture(file: Blob): Promise<ImageBitmap> {
  const native = await createImageBitmap(file).catch(() => null);
  if (native) return native;
  const heic = await isHeic(file).catch(() => false);
  const shown = await viaImage(file).catch(() => null);
  if (shown) return shown;
  if (!heic) throw new Error(UNREADABLE_PICTURE);
  try {
    return await viaHeic(file);
  } catch {
    throw new Error(UNREADABLE_HEIC);
  }
}

let webpEncodes: boolean | null = null;

export function canEncodeWebp(): boolean {
  if (webpEncodes === null) {
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    webpEncodes = canvas.toDataURL('image/webp').startsWith('data:image/webp');
    releaseCanvas(canvas);
  }
  return webpEncodes;
}

const kb = (bytes: number) => (bytes >= 1024 * 1024 ? `${bytes / (1024 * 1024)} mb` : `${bytes / 1024} kb`);

export function keepsFile(spec: PictureSpec, file: Blob, rect: Rect, width: number, height: number, turns: Turns): boolean {
  return !spec.size && turns === 0 && isWhole(rect, width, height) && file.size <= spec.max && KEPT_TYPES.includes(file.type);
}

export async function pictureFor(spec: PictureSpec, file: Blob, picture: ImageBitmap, rect: Rect, turns: Turns = 0): Promise<Blob> {
  const { width, height } = turnedSize(picture.width, picture.height, turns);
  if (spec.size) {
    const type = spec.type ?? 'image/jpeg';
    const from = sourceRect(rect, picture.width, picture.height, turns);
    for (const quality of type === 'image/png' ? [undefined] : spec.qualities) {
      const cut = await cutPicture(picture, from, spec.size.width, spec.size.height, type, quality, turns);
      if (cut.size <= spec.max) return cut;
    }
    throw new Error(`too much detail for ${kb(spec.max)}. try a plainer picture`);
  }
  if (keepsFile(spec, file, rect, width, height, turns)) return file;
  const r = wholePixels(rect, width, height);
  const from = sourceRect(r, picture.width, picture.height, turns);
  const type = assetType(file);
  for (const quality of type === 'image/png' ? [undefined] : spec.qualities) {
    const cut = await cutPicture(picture, from, r.w, r.h, type, quality, turns);
    if (cut.size <= spec.max) return cut;
  }
  throw new Error(`over ${kb(spec.max)} as a ${formatWord(type)}. try a smaller part`);
}

const CHAT_MAX_SIDE = 4096;
const CHAT_MAX_BYTES = 1024 * 1024;
export const CHAT_ANIMATED_MAX_BYTES = 4 * 1024 * 1024;

export function chatSize(width: number, height: number): { width: number; height: number } {
  const scale = Math.min(1, CHAT_MAX_SIDE / width, CHAT_MAX_SIDE / height);
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

export const SHRINK_STEPS: readonly number[] = [1, 0.75, 0.5, 0.35];
export const SHRINK_QUALITIES: readonly number[] = [0.82, 0.7, 0.55, 0.4];

export function shrinkSize(width: number, height: number, step: number): { width: number; height: number } {
  const most = chatSize(width, height);
  return { width: Math.max(1, Math.round(most.width * step)), height: Math.max(1, Math.round(most.height * step)) };
}

export function encodeTypes(webp: boolean): string[] {
  return webp ? ['image/webp', 'image/jpeg'] : ['image/jpeg'];
}

let lane: Promise<unknown> = Promise.resolve();

export function oneAtATime<T>(work: () => Promise<T>): Promise<T> {
  const run = lane.then(work, work);
  lane = run.catch(() => undefined);
  return run;
}

export function shrinkPicture(file: Blob, max: number, keeps: (file: Blob) => boolean): Promise<Blob> {
  return oneAtATime(() => shrinkNow(file, max, keeps));
}

async function shrinkNow(file: Blob, max: number, keeps: (file: Blob) => boolean): Promise<Blob> {
  const bitmap = await openPicture(file);
  try {
    const full = chatSize(bitmap.width, bitmap.height);
    if (keeps(file) && file.size <= max && full.width === bitmap.width && full.height === bitmap.height) return file;
    const rect = { x: 0, y: 0, w: bitmap.width, h: bitmap.height };
    const types = encodeTypes(canEncodeWebp());
    for (const step of SHRINK_STEPS) {
      const { width, height } = shrinkSize(bitmap.width, bitmap.height, step);
      const canvas = drawPicture(bitmap, rect, width, height);
      try {
        for (const type of types) {
          for (const quality of SHRINK_QUALITIES) {
            const blob = await encodeCanvas(canvas, type, quality);
            if (blob.type && blob.type !== type) break;
            if (blob.size <= max) return blob.type ? blob : new Blob([blob], { type });
          }
        }
      } finally {
        releaseCanvas(canvas);
      }
    }
    throw new Error(`that picture is too big. ${kb(max)} at most`);
  } finally {
    bitmap.close();
  }
}

export async function compressChatImage(file: Blob): Promise<Blob> {
  if (await isAnimatedFile(file)) {
    if (file.size > CHAT_ANIMATED_MAX_BYTES) throw new Error(`that animation is too big. ${kb(CHAT_ANIMATED_MAX_BYTES)} at most`);
    return file;
  }
  return shrinkPicture(file, CHAT_MAX_BYTES, (f) => f.type === 'image/webp');
}

export const ABOUT_PICTURE_MAX = 2 * 1024 * 1024;

export async function fitPicture(file: Blob, max: number): Promise<Blob> {
  if (await isAnimatedFile(file)) {
    if (file.size > max) throw new Error(`that animation is too big. ${kb(max)} at most`);
    return file;
  }
  return shrinkPicture(file, max, (f) => KEPT_TYPES.includes(f.type));
}
