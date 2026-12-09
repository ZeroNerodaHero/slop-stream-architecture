const HEIC_TYPES = new Set(['image/heic', 'image/heif', 'image/heic-sequence', 'image/heif-sequence']);
const HEIC_BRANDS = new Set(['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'hevm', 'hevs', 'mif1', 'msf1']);
const AVIF_BRANDS = new Set(['avif', 'avis']);
const HEIC_NAME = /\.(heic|heif|hif)$/i;

const text = (b: Uint8Array, at: number) => String.fromCharCode(b[at] ?? 0, b[at + 1] ?? 0, b[at + 2] ?? 0, b[at + 3] ?? 0);

export function isHeicType(type: string): boolean {
  return HEIC_TYPES.has(type.trim().toLowerCase());
}

export function isHeicName(name: string): boolean {
  return HEIC_NAME.test(name);
}

export function brandsOf(b: Uint8Array): string[] {
  if (b.length < 12 || text(b, 4) !== 'ftyp') return [];
  const size = (((b[0] ?? 0) << 24) | ((b[1] ?? 0) << 16) | ((b[2] ?? 0) << 8) | (b[3] ?? 0)) >>> 0;
  const end = Math.min(b.length, Math.max(size, 16));
  const brands = [text(b, 8)];
  for (let at = 16; at + 4 <= end; at += 4) brands.push(text(b, at));
  return brands;
}

export function isHeicHead(b: Uint8Array): boolean {
  const brands = brandsOf(b);
  const major = brands[0];
  if (!major || !HEIC_BRANDS.has(major)) return false;
  if (major === 'mif1' || major === 'msf1') return !brands.some((brand) => AVIF_BRANDS.has(brand));
  return true;
}

export const HEAD_BYTES = 64;

export async function isHeic(file: Blob): Promise<boolean> {
  if (isHeicType(file.type)) return true;
  if (typeof File !== 'undefined' && file instanceof File && isHeicName(file.name)) return true;
  return isHeicHead(new Uint8Array(await file.slice(0, HEAD_BYTES).arrayBuffer()));
}
