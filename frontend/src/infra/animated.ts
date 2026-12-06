const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

const byte = (b: Uint8Array, i: number) => b[i] ?? 0;

const ascii = (b: Uint8Array, at: number, text: string) => text.split('').every((c, i) => b[at + i] === c.charCodeAt(0));

function colorTable(packed: number): number {
  return packed & 0x80 ? 3 << ((packed & 0x07) + 1) : 0;
}

function skipBlocks(b: Uint8Array, at: number): number | null {
  for (;;) {
    if (at >= b.length) return null;
    const n = byte(b, at);
    at += 1;
    if (n === 0) return at;
    at += n;
  }
}

function gifAnimated(b: Uint8Array): boolean {
  if (b.length < 13) return false;
  let at = 13 + colorTable(byte(b, 10));
  let frames = 0;
  for (;;) {
    if (at >= b.length) return frames > 0;
    const intro = byte(b, at);
    if (intro === 0x3b) return false;
    if (intro === 0x21) {
      const next = skipBlocks(b, at + 2);
      if (next === null) return frames > 0;
      at = next;
    } else if (intro === 0x2c) {
      frames += 1;
      if (frames > 1) return true;
      if (at + 9 >= b.length) return true;
      const next = skipBlocks(b, at + 10 + colorTable(byte(b, at + 9)) + 1);
      if (next === null) return true;
      at = next;
    } else {
      return true;
    }
  }
}

function webpAnimated(b: Uint8Array): boolean {
  let at = 12;
  while (at + 8 <= b.length) {
    const len = (byte(b, at + 4) | (byte(b, at + 5) << 8) | (byte(b, at + 6) << 16) | (byte(b, at + 7) << 24)) >>> 0;
    if (ascii(b, at, 'VP8X') && byte(b, at + 8) & 0x02) return true;
    if (ascii(b, at, 'ANIM') || ascii(b, at, 'ANMF')) return true;
    at += 8 + len + (len & 1);
  }
  return false;
}

function pngAnimated(b: Uint8Array): boolean {
  let at = 8;
  while (at + 8 <= b.length) {
    const len = ((byte(b, at) << 24) | (byte(b, at + 1) << 16) | (byte(b, at + 2) << 8) | byte(b, at + 3)) >>> 0;
    if (ascii(b, at + 4, 'acTL')) return true;
    if (ascii(b, at + 4, 'IDAT')) return false;
    at += 12 + len;
  }
  return false;
}

export function isAnimated(b: Uint8Array): boolean {
  if (ascii(b, 0, 'GIF87a') || ascii(b, 0, 'GIF89a')) return gifAnimated(b);
  if (b.length >= 12 && ascii(b, 0, 'RIFF') && ascii(b, 8, 'WEBP')) return webpAnimated(b);
  if (PNG_MAGIC.every((v, i) => b[i] === v)) return pngAnimated(b);
  return false;
}

export async function isAnimatedFile(file: Blob): Promise<boolean> {
  try {
    return isAnimated(new Uint8Array(await file.arrayBuffer()));
  } catch {
    return false;
  }
}
