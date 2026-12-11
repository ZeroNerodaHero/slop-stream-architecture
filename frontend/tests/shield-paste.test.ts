import assert from 'node:assert/strict';
import { test } from 'node:test';

import { fillWords, pastedWords } from '../src/infra/shield/phrase.ts';

const PHRASE = 'legal winner thank year wave sausage worth useful legal winner thank yellow';
const WORDS = PHRASE.split(' ');
const EMPTY = Array.from({ length: 12 }, () => '');

test('a plain phrase splits into its 12 words', () => {
  assert.deepEqual(pastedWords(PHRASE), WORDS);
});

test('numbering like 1. and 1) is stripped', () => {
  const dotted = WORDS.map((w, i) => `${i + 1}. ${w}`).join(' ');
  const parens = WORDS.map((w, i) => `${i + 1}) ${w}`).join(' ');
  const glued = WORDS.map((w, i) => `${i + 1}.${w}`).join(' ');
  assert.deepEqual(pastedWords(dotted), WORDS);
  assert.deepEqual(pastedWords(parens), WORDS);
  assert.deepEqual(pastedWords(glued), WORDS);
});

test('commas, newlines, tabs and extra spaces all separate words', () => {
  assert.deepEqual(pastedWords(WORDS.join(', ')), WORDS);
  assert.deepEqual(pastedWords(WORDS.join('\n')), WORDS);
  assert.deepEqual(pastedWords(WORDS.map((w, i) => `${String(i + 1).padStart(2, ' ')}. ${w}`).join('\r\n')), WORDS);
  assert.deepEqual(pastedWords(`   ${WORDS.join('   \t ')}   \n`), WORDS);
});

test('pasted text is lowercased', () => {
  assert.deepEqual(pastedWords('Legal WINNER'), ['legal', 'winner']);
});

test('a full phrase pasted into cell 1 fills all 12', () => {
  assert.deepEqual(fillWords(EMPTY, 0, pastedWords(PHRASE)), WORDS);
});

test('pasting into a middle cell fills from that cell and keeps the ones before', () => {
  const start = fillWords(EMPTY, 0, ['legal', 'winner', 'thank']);
  const out = fillWords(start, 3, pastedWords('4. year 5. wave'));
  assert.deepEqual(out.slice(0, 5), ['legal', 'winner', 'thank', 'year', 'wave']);
  assert.deepEqual(
    out.slice(5),
    Array.from({ length: 7 }, () => '')
  );
});

test('words past the last cell are dropped', () => {
  const out = fillWords(EMPTY, 10, pastedWords(PHRASE));
  assert.equal(out.length, 12);
  assert.deepEqual(out.slice(10), ['legal', 'winner']);
  assert.deepEqual(
    out.slice(0, 10),
    Array.from({ length: 10 }, () => '')
  );
});
