import assert from 'node:assert/strict';
import { test } from 'node:test';

import { RENAME_DAYS, renameWait, renameWords } from '../src/infra/group-rename.ts';

const DAY = 86_400;
const NOW = 1_800_000_000_000;

test('a group never renamed can rename now', () => {
  assert.equal(renameWait(null, NOW), 0);
  assert.equal(renameWait(undefined, NOW), 0);
});

test('a fresh rename locks for 180 days', () => {
  assert.equal(renameWait(NOW / 1000, NOW), RENAME_DAYS);
  assert.equal(renameWords(renameWait(NOW / 1000, NOW)), 'rename in 180d');
});

test('the wait counts down in whole days, rounded up', () => {
  assert.equal(renameWait(NOW / 1000 - 38 * DAY, NOW), 142);
  assert.equal(renameWait(NOW / 1000 - 38 * DAY - 1, NOW), 142);
  assert.equal(renameWait(NOW / 1000 - 179 * DAY - 1, NOW), 1);
});

test('after 180 days it unlocks', () => {
  assert.equal(renameWait(NOW / 1000 - 180 * DAY, NOW), 0);
  assert.equal(renameWait(NOW / 1000 - 400 * DAY, NOW), 0);
});

test('the locked words stay short and lowercase', () => {
  const words = renameWords(142);
  assert.equal(words, words.toLowerCase());
  assert.ok(words.split(' ').length <= 8);
});
