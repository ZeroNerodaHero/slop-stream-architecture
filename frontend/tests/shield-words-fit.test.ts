import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { wordlist } from '@scure/bip39/wordlists/english.js';

const src = (p: string) => readFileSync(new URL('../src/shared-components/shield/' + p, import.meta.url), 'utf8');
const setup = src('ShieldSetupModal.tsx');
const unlock = src('WordsUnlock.tsx');
const sheet = src('ShieldUnlockSheet.tsx');
const wordsGrid = setup.slice(setup.indexOf('function Words('), setup.indexOf('function GhostFooter('));
const GRID = 'grid-cols-[repeat(auto-fill,minmax(max(calc(8ch_+_3rem_+_1px),calc((100%_-_1rem)_/_3)),1fr))]';
const FIT = 'min-w-[calc(8ch_+_1.25rem_+_1px)]';
const LONGEST = Math.max(...wordlist.map((w) => w.length));
const EIGHT = wordlist.filter((w) => w.length === 8);

test('the longest bip39 english word is 8 letters, which the 8ch cells are sized for', () => {
  assert.equal(LONGEST, 8);
  assert.ok(EIGHT.length > 50);
});

test('no recovery word grid clips its words', () => {
  for (const [name, code] of [
    ['view', wordsGrid],
    ['input', unlock]
  ] as const) {
    assert.doesNotMatch(code, /\btruncate\b|text-ellipsis|overflow-hidden|text-clip/, name);
    assert.ok(code.includes(GRID), name + ' grid');
    assert.ok(code.includes(FIT), name + ' cell');
    assert.ok(code.includes('font-code text-sm'), name + ' ch is measured in the mono font');
  }
  assert.match(wordsGrid, /whitespace-nowrap font-code text-sm font-semibold">\{word\}/);
});

test('the view modal has no copy row under the header', () => {
  assert.ok(!setup.includes('write these down'));
  assert.ok(!setup.includes('CopyWords'));
  assert.ok(!setup.includes('clipboard'));
  assert.ok(!setup.includes('RiFileCopyLine'));
});

test('modals holding a word grid scale with the text size', () => {
  assert.ok(setup.includes('w-[min(27rem,calc(100vw-3rem))]'));
  assert.ok(sheet.includes('w-[min(27rem,calc(100vw-3rem))]'));
});

const MONO_ADVANCE = 0.6;
function columns(gridPx: number, scale: number) {
  const rem = 16 * scale;
  const ch = 14 * scale * MONO_ADVANCE;
  const min = Math.max(8 * ch + 3 * rem + 1, (gridPx - rem) / 3);
  const gap = 0.5 * rem;
  return Math.max(1, Math.floor((gridPx + gap) / (min + gap) + 1e-9));
}
const word8 = (scale: number) => 8 * 14 * scale * MONO_ADVANCE;
const cell = (gridPx: number, scale: number) => {
  const n = columns(gridPx, scale);
  return (gridPx - (n - 1) * 0.5 * 16 * scale) / n - 3 * 16 * scale - 1;
};

test('computed widths: 3 columns on desktop at every text size, 2 at 390px, and 8 letters always fit', () => {
  for (const scale of [0.8, 0.9, 1, 1.1, 1.25]) {
    const desktop = Math.min(27 * 16 * scale, 1280 - 48) - 2 - 2 * 20 * scale;
    assert.equal(columns(desktop, scale), 3, 'desktop ' + scale);
    assert.ok(cell(desktop, scale) >= word8(scale), 'desktop fit ' + scale);
    const phone = 390 - 2 * 20 * scale;
    assert.ok(cell(phone, scale) >= word8(scale), 'phone fit ' + scale);
  }
  assert.equal(columns(390 - 40, 1), 2);
  assert.ok(columns(767 - 40, 1) <= 3);
});
