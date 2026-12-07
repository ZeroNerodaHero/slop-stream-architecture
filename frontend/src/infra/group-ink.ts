import { fromHex, isDark } from './theme.ts';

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
