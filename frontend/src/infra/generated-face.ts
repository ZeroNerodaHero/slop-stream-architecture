import { AVATAR_SIZE, BG, BOW, CLOTHES, HAIR, OUTLINE, REGION_MAP, SKIN, WHITE } from '@/shared-components/avatar-data';

export function faceHash(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

const rgbOf = (hex: string): [number, number, number] => [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];

function paletteFor(key: string): Record<string, [number, number, number]> {
  const h = faceHash(key);
  return {
    '0': rgbOf(OUTLINE),
    '1': rgbOf(SKIN[h & 0xf]!),
    '2': rgbOf(HAIR[(h >> 4) & 0xf]!),
    '3': rgbOf(WHITE),
    '4': rgbOf(BOW),
    '5': rgbOf(CLOTHES[(h >> 8) & 0xf]!),
    '6': rgbOf(BG[(h >> 12) & 0xf]!)
  };
}

export const faceKey = (name: string) => name.trim().toLowerCase();

export function paintFace(ctx: CanvasRenderingContext2D, key: string) {
  const palette = paletteFor(key);
  const img = ctx.createImageData(AVATAR_SIZE, AVATAR_SIZE);
  for (let i = 0; i < REGION_MAP.length; i++) {
    const [r, g, b] = palette[REGION_MAP[i]!] ?? [0, 0, 0];
    const o = i * 4;
    img.data[o] = r;
    img.data[o + 1] = g;
    img.data[o + 2] = b;
    img.data[o + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
}
