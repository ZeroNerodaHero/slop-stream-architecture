import assert from 'node:assert/strict';
import { test } from 'node:test';

import { uidOfLine, uidOfName } from '../src/infra/voice-heard.ts';

const roster = new Map([
  ['bea', 'roster-bea'],
  ['cal', 'roster-cal']
]);

test("a line is keyed by its seat's own uid before the roster", () => {
  const seats = [
    { user: 'bea', line: 1, uid: 'seat-bea' },
    { user: 'dee', line: 2, uid: 'seat-dee' }
  ];
  assert.equal(uidOfLine(seats, 1, roster), 'seat-bea');
  assert.equal(uidOfLine(seats, 2, new Map()), 'seat-dee');
});

test('a seat from an old voice server falls back to the roster', () => {
  const seats = [
    { user: 'cal', line: 3 },
    { user: 'bea', line: 4, uid: '' },
    { user: 'dee', line: 5 }
  ];
  assert.equal(uidOfLine(seats, 3, roster), 'roster-cal');
  assert.equal(uidOfLine(seats, 4, roster), 'roster-bea');
  assert.equal(uidOfLine(seats, 5, roster), undefined);
});

test('a line nobody sits on has no uid', () => {
  assert.equal(uidOfLine([{ user: 'bea', line: 1, uid: 'seat-bea' }], 2, roster), undefined);
  assert.equal(uidOfLine([], 1, roster), undefined);
});

test("a name is keyed by its seat's uid, then by what the roster knows", () => {
  const seats = [
    { user: 'bea', line: 1, uid: 'seat-bea' },
    { user: 'cal', line: 2 }
  ];
  assert.equal(uidOfName(seats, 'bea', undefined), 'seat-bea');
  assert.equal(uidOfName(seats, 'bea', 'roster-bea'), 'seat-bea');
  assert.equal(uidOfName(seats, 'cal', 'roster-cal'), 'roster-cal');
  assert.equal(uidOfName(seats, 'cal', undefined), undefined);
  assert.equal(uidOfName(seats, 'dee', 'roster-dee'), 'roster-dee');
  assert.equal(uidOfName(seats, 'dee', undefined), undefined);
});
