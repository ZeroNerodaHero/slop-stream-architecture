const LEVEL_M: { ec: number; blocks: number[] }[] = [
  { ec: 10, blocks: [16] },
  { ec: 16, blocks: [28] },
  { ec: 26, blocks: [44] },
  { ec: 18, blocks: [32, 32] },
  { ec: 24, blocks: [43, 43] },
  { ec: 16, blocks: [27, 27, 27, 27] }
];
const ALIGN: number[][] = [[], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34]];

const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
for (let i = 0, x = 1; i < 255; i++) {
  EXP[i] = x;
  LOG[x] = i;
  x <<= 1;
  if (x & 0x100) x ^= 0x11d;
}
for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255]!;

const mul = (a: number, b: number) => (a && b ? EXP[LOG[a]! + LOG[b]!]! : 0);

export function rsEc(data: readonly number[], n: number): number[] {
  let g = [1];
  for (let i = 0; i < n; i++) {
    const next = Array.from({ length: g.length + 1 }, () => 0);
    g.forEach((c, j) => {
      next[j]! ^= c;
      next[j + 1]! ^= mul(c, EXP[i]!);
    });
    g = next;
  }
  const r = Array.from({ length: n }, () => 0);
  for (const d of data) {
    const f = d ^ r.shift()!;
    r.push(0);
    for (let j = 0; j < n; j++) r[j]! ^= mul(g[j + 1]!, f);
  }
  return r;
}

export function formatBits(mask: number): number {
  let rem = mask;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >> 9) * 0x537);
  return ((mask << 10) | rem) ^ 0x5412;
}

export function numericCodewords(digits: string, version: number): number[] {
  const cap = LEVEL_M[version - 1]!.blocks.reduce((a, b) => a + b, 0) * 8;
  const bits: number[] = [];
  const push = (v: number, n: number) => {
    for (let i = n - 1; i >= 0; i--) bits.push((v >> i) & 1);
  };
  push(1, 4);
  push(digits.length, 10);
  for (let i = 0; i < digits.length; i += 3) {
    const part = digits.slice(i, i + 3);
    push(Number(part), [0, 4, 7, 10][part.length]!);
  }
  if (bits.length > cap) throw new Error('too long');
  push(0, Math.min(4, cap - bits.length));
  while (bits.length % 8) bits.push(0);
  const out: number[] = [];
  for (let i = 0; i < bits.length; i += 8) out.push(bits.slice(i, i + 8).reduce((a, b) => (a << 1) | b, 0));
  for (let pad = 0xec; out.length < cap / 8; pad ^= 0xec ^ 0x11) out.push(pad);
  return out;
}

export function interleave(data: readonly number[], version: number): number[] {
  const { ec, blocks } = LEVEL_M[version - 1]!;
  const split: number[][] = [];
  let at = 0;
  for (const n of blocks) {
    split.push(data.slice(at, at + n));
    at += n;
  }
  const out: number[] = [];
  for (let i = 0; i < Math.max(...blocks); i++) for (const b of split) if (i < b.length) out.push(b[i]!);
  const ecs = split.map((b) => rsEc(b, ec));
  for (let i = 0; i < ec; i++) for (const e of ecs) out.push(e[i]!);
  return out;
}

export function reserved(version: number): { size: number; fn: boolean[]; dark: boolean[] } {
  const size = 17 + 4 * version;
  const fn = Array.from({ length: size * size }, () => false);
  const dark = Array.from({ length: size * size }, () => false);
  const set = (x: number, y: number, on: boolean) => {
    fn[y * size + x] = true;
    dark[y * size + x] = on;
  };
  for (const [cx, cy] of [
    [0, 0],
    [size - 7, 0],
    [0, size - 7]
  ] as const) {
    for (let dy = -1; dy <= 7; dy++)
      for (let dx = -1; dx <= 7; dx++) {
        const x = cx + dx;
        const y = cy + dy;
        if (x < 0 || y < 0 || x >= size || y >= size) continue;
        const ring = Math.max(Math.abs(dx - 3), Math.abs(dy - 3));
        set(x, y, ring !== 2 && ring !== 4);
      }
  }
  for (let i = 8; i < size - 8; i++) {
    set(i, 6, i % 2 === 0);
    set(6, i, i % 2 === 0);
  }
  const at = ALIGN[version - 1]!;
  for (const cy of at)
    for (const cx of at) {
      if ((cx === 6 && cy === 6) || (cx === 6 && cy === at.at(-1)) || (cy === 6 && cx === at.at(-1))) continue;
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) set(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
    }
  formatAt(size).forEach(([x, y]) => set(x, y, false));
  set(8, size - 8, true);
  return { size, fn, dark };
}

export function formatAt(size: number): [number, number][] {
  const first: [number, number][] = [];
  for (let i = 0; i <= 5; i++) first.push([8, i]);
  first.push([8, 7], [8, 8], [7, 8]);
  for (let i = 9; i < 15; i++) first.push([14 - i, 8]);
  const second: [number, number][] = [];
  for (let i = 0; i < 8; i++) second.push([size - 1 - i, 8]);
  for (let i = 8; i < 15; i++) second.push([8, size - 15 + i]);
  return [...first, ...second];
}

export function dataOrder(size: number, fn: readonly boolean[]): number[] {
  const out: number[] = [];
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    const up = ((right + 1) & 2) === 0;
    for (let v = 0; v < size; v++) {
      const y = up ? size - 1 - v : v;
      for (let j = 0; j < 2; j++) {
        const i = y * size + right - j;
        if (!fn[i]) out.push(i);
      }
    }
  }
  return out;
}

export function masked(mask: number, x: number, y: number): boolean {
  switch (mask) {
    case 0:
      return (x + y) % 2 === 0;
    case 1:
      return y % 2 === 0;
    case 2:
      return x % 3 === 0;
    case 3:
      return (x + y) % 3 === 0;
    case 4:
      return (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0;
    case 5:
      return ((x * y) % 2) + ((x * y) % 3) === 0;
    case 6:
      return (((x * y) % 2) + ((x * y) % 3)) % 2 === 0;
    default:
      return (((x + y) % 2) + ((x * y) % 3)) % 2 === 0;
  }
}

const FINDER_LIKE = ['10111010000', '00001011101'];

function penalty(size: number, dark: readonly boolean[]): number {
  let score = 0;
  const at = (x: number, y: number) => dark[y * size + x]!;
  for (const line of [0, 1]) {
    for (let a = 0; a < size; a++) {
      let run = 1;
      let text = '';
      for (let b = 0; b < size; b++) {
        const here = line ? at(a, b) : at(b, a);
        text += here ? '1' : '0';
        if (b === 0) continue;
        const prev = line ? at(a, b - 1) : at(b - 1, a);
        if (here === prev) run++;
        else {
          if (run >= 5) score += run - 2;
          run = 1;
        }
      }
      if (run >= 5) score += run - 2;
      for (const p of FINDER_LIKE) for (let i = text.indexOf(p); i >= 0; i = text.indexOf(p, i + 1)) score += 40;
    }
  }
  for (let y = 0; y + 1 < size; y++)
    for (let x = 0; x + 1 < size; x++) {
      const c = at(x, y);
      if (c === at(x + 1, y) && c === at(x, y + 1) && c === at(x + 1, y + 1)) score += 3;
    }
  const total = size * size;
  const on = dark.filter(Boolean).length;
  return score + (Math.ceil(Math.abs(on * 20 - total * 10) / total) - 1) * 10;
}

export function draw(codewords: readonly number[], version: number, mask: number): { size: number; dark: boolean[] } {
  const { size, fn, dark } = reserved(version);
  const bits = codewords.flatMap((c) => Array.from({ length: 8 }, (_, i) => ((c >> (7 - i)) & 1) === 1));
  dataOrder(size, fn).forEach((i, n) => {
    dark[i] = (bits[n] ?? false) !== masked(mask, i % size, Math.floor(i / size));
  });
  const f = formatBits(mask);
  formatAt(size).forEach(([x, y], n) => {
    dark[y * size + x] = ((f >> (n % 15)) & 1) === 1;
  });
  return { size, dark };
}

const dataBits = (version: number) => LEVEL_M[version - 1]!.blocks.reduce((a, b) => a + b, 0) * 8;

export function byteCodewords(bytes: Uint8Array, version: number): number[] {
  const cap = dataBits(version);
  const bits: number[] = [];
  const push = (v: number, n: number) => {
    for (let i = n - 1; i >= 0; i--) bits.push((v >> i) & 1);
  };
  push(4, 4);
  push(bytes.length, 8);
  for (const b of bytes) push(b, 8);
  if (bits.length > cap) throw new Error('too long');
  push(0, Math.min(4, cap - bits.length));
  while (bits.length % 8) bits.push(0);
  const out: number[] = [];
  for (let i = 0; i < bits.length; i += 8) out.push(bits.slice(i, i + 8).reduce((a, b) => (a << 1) | b, 0));
  for (let pad = 0xec; out.length < cap / 8; pad ^= 0xec ^ 0x11) out.push(pad);
  return out;
}

export function qrBytes(text: string): { size: number; dark: boolean[]; version: number } {
  const bytes = new TextEncoder().encode(text);
  const version = LEVEL_M.findIndex((_, i) => 12 + bytes.length * 8 <= dataBits(i + 1)) + 1;
  if (version === 0) throw new Error('too long');
  return { ...bestMask(interleave(byteCodewords(bytes, version), version), version), version };
}

export function qrNumeric(digits: string): { size: number; dark: boolean[] } {
  const clean = digits.replace(/\D/g, '');
  const version = LEVEL_M.findIndex((v) => 14 + Math.ceil((clean.length * 10) / 3) <= v.blocks.reduce((a, b) => a + b, 0) * 8) + 1;
  if (version === 0) throw new Error('too long');
  return bestMask(interleave(numericCodewords(clean, version), version), version);
}

function bestMask(codewords: readonly number[], version: number): { size: number; dark: boolean[] } {
  let best: { size: number; dark: boolean[] } | null = null;
  let bestScore = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    const drawn = draw(codewords, version, mask);
    const score = penalty(drawn.size, drawn.dark);
    if (score < bestScore) {
      best = drawn;
      bestScore = score;
    }
  }
  return best!;
}

export function qrPath(size: number, dark: readonly boolean[]): string {
  let d = '';
  dark.forEach((on, i) => {
    if (on) d += `M${i % size} ${Math.floor(i / size)}h1v1h-1z`;
  });
  return d;
}
