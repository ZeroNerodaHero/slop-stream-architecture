import assert from 'node:assert/strict';
import { test } from 'node:test';

import { isAnimated } from '../src/infra/animated.ts';

const bytes = (...parts: (string | number[])[]) => new Uint8Array(parts.flatMap((p) => (typeof p === 'string' ? p.split('').map((c) => c.charCodeAt(0)) : p)));
const le = (n: number) => [n & 255, (n >> 8) & 255, (n >> 16) & 255, (n >> 24) & 255];
const be = (n: number) => [(n >> 24) & 255, (n >> 16) & 255, (n >> 8) & 255, n & 255];
const riff = (...chunks: [string, number[]][]) => bytes('RIFF', [0, 0, 0, 0], 'WEBP', ...chunks.flatMap(([kind, body]): (string | number[])[] => [kind, le(body.length), body, body.length & 1 ? [0] : []]));
const png = (...kinds: string[]) => bytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], ...kinds.flatMap((k): (string | number[])[] => [be(0), k, be(0)]));
const frame = [0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 1, 0, 0];
const gif = (frames: number) => bytes('GIF89a', [1, 0, 1, 0, 0, 0, 0], ...Array.from({ length: frames }, () => frame), [0x3b]);

test('a gif is animated with two frames or more', () => {
  assert.equal(isAnimated(gif(1)), false);
  assert.equal(isAnimated(gif(2)), true);
  assert.equal(isAnimated(gif(5)), true);
});

test('a webp is animated by its flag or an animation chunk', () => {
  assert.equal(isAnimated(riff(['VP8 ', Array(11).fill(0)])), false);
  assert.equal(isAnimated(riff(['VP8X', [0x02, 0, 0, 0, 0, 0, 0, 0, 0, 0]])), true);
  assert.equal(isAnimated(riff(['VP8X', Array(10).fill(0)], ['ANMF', Array(16).fill(0)])), true);
});

test('a png is animated only with acTL before IDAT', () => {
  assert.equal(isAnimated(png('IHDR', 'IDAT', 'IEND')), false);
  assert.equal(isAnimated(png('IHDR', 'acTL', 'IDAT', 'IEND')), true);
  assert.equal(isAnimated(png('IHDR', 'IDAT', 'acTL', 'IEND')), false);
});

test('anything else is still', () => {
  assert.equal(isAnimated(new Uint8Array()), false);
  assert.equal(isAnimated(bytes([0xff, 0xd8, 0xff, 0xe0])), false);
  assert.equal(isAnimated(bytes('not a picture')), false);
});
