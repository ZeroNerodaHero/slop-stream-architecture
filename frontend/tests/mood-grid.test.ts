import assert from 'node:assert/strict';
import { test } from 'node:test';

import { MOOD_COLUMNS, MOODS, moodMove } from '../src/infra/mascot.ts';

test('the mood grid is three by three with no wave', () => {
  assert.equal(MOODS.length, MOOD_COLUMNS * MOOD_COLUMNS);
  assert.ok(!(MOODS as readonly string[]).includes('wave'));
});

test('arrows walk the grid and stop at its edges', () => {
  assert.equal(moodMove(0, 'ArrowRight'), 1);
  assert.equal(moodMove(0, 'ArrowLeft'), 0);
  assert.equal(moodMove(0, 'ArrowUp'), 0);
  assert.equal(moodMove(1, 'ArrowDown'), 4);
  assert.equal(moodMove(7, 'ArrowDown'), 7);
  assert.equal(moodMove(8, 'ArrowRight'), 8);
  assert.equal(moodMove(4, 'Home'), 0);
  assert.equal(moodMove(4, 'End'), 8);
  assert.equal(moodMove(4, 'x'), 4);
});
