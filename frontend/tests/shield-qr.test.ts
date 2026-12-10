import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { dataOrder, draw, formatAt, formatBits, interleave, masked, numericCodewords, qrNumeric, qrPath, reserved, rsEc } from '../src/infra/shield/qr.ts';

const V = JSON.parse(readFileSync(new URL('./shield-vectors.json', import.meta.url), 'utf8'));

function decode(size: number, dark: readonly boolean[]): { digits: string; mask: number } {
  const version = (size - 17) / 4;
  const { fn } = reserved(version);
  const at = formatAt(size);
  const read = (from: number) => at.slice(from, from + 15).reduce((f, [x, y], n) => f | ((dark[y * size + x] ? 1 : 0) << n), 0);
  const first = read(0);
  assert.equal(read(15), first, 'both format copies agree');
  const mask = [0, 1, 2, 3, 4, 5, 6, 7].find((m) => formatBits(m) === first);
  assert.notEqual(mask, undefined, 'format bits name a level m mask');
  const bits = dataOrder(size, fn).map((i) => dark[i] !== masked(mask!, i % size, Math.floor(i / size)));
  const words: number[] = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) words.push(bits.slice(i, i + 8).reduce((a, b) => (a << 1) | (b ? 1 : 0), 0));
  assert.equal(version, 2);
  const data = words.slice(0, 28);
  assert.deepEqual(words.slice(28, 44), rsEc(data, 16), 'the error correction checks out');
  const stream = data.flatMap((c) => Array.from({ length: 8 }, (_, i) => (c >> (7 - i)) & 1));
  let p = 0;
  const take = (n: number) => {
    let v = 0;
    for (let i = 0; i < n; i++) v = (v << 1) | stream[p++]!;
    return v;
  };
  assert.equal(take(4), 1, 'numeric mode');
  const count = take(10);
  let digits = '';
  while (digits.length < count) {
    const left = count - digits.length;
    const n = Math.min(3, left);
    digits += String(take([0, 4, 7, 10][n]!)).padStart(n, '0');
  }
  return { digits, mask: mask! };
}

test('reed-solomon matches the known answers', () => {
  assert.deepEqual(rsEc([32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236, 17, 236, 17], 10), [196, 35, 39, 119, 235, 215, 231, 226, 93, 23]);
  assert.deepEqual(numericCodewords('01234567', 1), [16, 32, 12, 86, 97, 128, 236, 17, 236, 17, 236, 17, 236, 17, 236, 17]);
  assert.deepEqual(rsEc(numericCodewords('01234567', 1), 10), [165, 36, 212, 193, 237, 54, 199, 135, 44, 85]);
});

test('format bits match the level m table', () => {
  assert.equal(formatBits(0).toString(2).padStart(15, '0'), '101010000010010');
  assert.equal(formatBits(5).toString(2).padStart(15, '0'), '100000011001110');
  assert.equal(formatBits(4).toString(2).padStart(15, '0'), '100010111111001');
  assert.equal(formatBits(7).toString(2).padStart(15, '0'), '100101010100000');
});

test('the safety code qr reads back as the same 60 digits', () => {
  const numeric: string = V.safety_code_alice_bob.numeric;
  const { size, dark } = qrNumeric(numeric);
  assert.equal(size, 25);
  const back = decode(size, dark);
  assert.equal(back.digits, numeric.replace(/ /g, ''));
  assert.equal(back.digits.length, 60);
  const codewords = interleave(numericCodewords(back.digits, 2), 2);
  assert.equal(dataOrder(25, reserved(2).fn).length, 359);
  for (let mask = 0; mask < 8; mask++) {
    const drawn = draw(codewords, 2, mask);
    assert.deepEqual(decode(drawn.size, drawn.dark), { digits: back.digits, mask });
  }
});

test('finder patterns sit in three corners and the path draws every dark module', () => {
  const { size, dark } = qrNumeric('123456');
  assert.equal(size, 21);
  const row = (y: number, x0: number) => Array.from({ length: 7 }, (_, i) => (dark[y * size + x0 + i] ? 1 : 0)).join('');
  for (const x0 of [0, size - 7]) {
    assert.equal(row(0, x0), '1111111');
    assert.equal(row(2, x0), '1011101');
  }
  assert.equal(row(size - 7, 0), '1111111');
  assert.equal(qrPath(size, dark).split('M').length - 1, dark.filter(Boolean).length);
});
