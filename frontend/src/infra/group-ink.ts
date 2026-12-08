import { contrast, fromHex, hex, isDark, READABLE, rgb, type RGB } from './theme.ts';

export const GROUP_INKS = [
  { hex: '#ffffff', name: 'white' },
  { hex: '#000000', name: 'black' }
] as const;

const HEX = /^#[0-9a-f]{6}$/;

export function cleanInk(raw: string | null | undefined): string | null {
  const hex = (raw ?? '').trim().toLowerCase();
  return HEX.test(hex) ? hex : null;
}

export function autoInk(color: string): string {
  return isDark(fromHex(color)) ? '#fff' : '#000';
}

export function groupInk(color: string, text?: string | null): string {
  return cleanInk(text) ?? autoInk(color);
}

export function emoteGroupInk(color: string | null | undefined, bg: RGB): string | null {
  const clean = cleanInk(color);
  if (!clean) return null;
  const dark = isDark(bg);
  const keep = dark ? 0.8 : 0.75;
  const toward = dark ? 255 : 0;
  const [r, g, b] = fromHex(clean).map((v) => v * keep + toward * (1 - keep));
  const ink = rgb(r ?? 0, g ?? 0, b ?? 0);
  return contrast(ink, bg) >= READABLE ? hex(ink) : null;
}
