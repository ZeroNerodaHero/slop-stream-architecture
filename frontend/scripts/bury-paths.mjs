import { readFileSync, writeFileSync } from 'node:fs';

const here = new URL('../src/shared-components/', import.meta.url);
const data = readFileSync(new URL('avatar-data.ts', here), 'utf8');
const map = data.match(/REGION_MAP = "([0-9]+)"/)[1];
const size = Number(data.match(/AVATAR_SIZE = (\d+)/)[1]);

const HAND = [
  '..00.00.00...',
  '.0110110110..',
  '.0110110110..',
  '.0110110110.0',
  '.011011011000',
  '.011011011010',
  '.011111111010',
  '0001111111110',
  '0110111111110',
  '0111111111110',
  '.011111111110',
  '.01111111110.',
  '..011111110..',
  '...0111110...',
  '...0111110...',
  '...0000000...'
];

export function runs(rows, keys) {
  const out = Object.fromEntries(keys.map((k) => [k, '']));
  rows.forEach((row, y) => {
    let x = 0;
    while (x < row.length) {
      const c = row[x];
      let end = x;
      while (end < row.length && row[end] === c) end++;
      if (c in out) out[c] += `M${x} ${y}h${end - x}v1h-${end - x}z`;
      x = end;
    }
  });
  return out;
}

const rows = Array.from({ length: size }, (_, y) => map.slice(y * size, (y + 1) * size));
const body = runs(rows, ['0', '1', '2', '3', '4', '5']);
const hand = runs(HAND, ['0', '1']);
const names = { 0: 'outline', 1: 'skin', 2: 'hair', 3: 'white', 4: 'bow', 5: 'clothes' };
const lines = (paths) => Object.entries(paths).map(([k, d]) => `  ${names[k]}: '${d}'`).join(',\n');
writeFileSync(
  new URL('bury-paths.ts', here),
  `export const BURY_PATHS = {\n${lines(body)}\n} as const;\n\nexport const HAND_PATHS = {\n${lines(hand)}\n} as const;\n`
);
