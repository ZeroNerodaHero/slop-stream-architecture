import assert from 'node:assert/strict';
import { test } from 'node:test';

import { EMOTE_COLUMNS, emoteRows, emoteSlots, type GroupEmote, MAX_EMOTES, rowsThatFit } from '../src/infra/emote-text.ts';

const emote = (i: number): GroupEmote => ({ id: `id-${i}`, name: `e${i}`, by: 'billy', at: i });
const list = (n: number) => Array.from({ length: n }, (_, i) => emote(i));

test('rows that fit count whole square rows with gaps', () => {
  assert.equal(EMOTE_COLUMNS, 5);
  assert.equal(rowsThatFit(500, 600, 10), 4);
  assert.equal(rowsThatFit(478, 600, 10), 4);
  assert.equal(rowsThatFit(477, 600, 10), 3);
  assert.equal(rowsThatFit(112, 600, 10), 1);
  assert.equal(rowsThatFit(111, 600, 10), 0);
  assert.equal(rowsThatFit(0, 600, 10), 0);
  assert.equal(rowsThatFit(-40, 600, 10), 0);
  assert.equal(rowsThatFit(500, 0, 10), 0);
  assert.equal(rowsThatFit(Number.NaN, 600, 10), 0);
});

test('rows fill the room when the emotes need less', () => {
  assert.equal(emoteRows(7, MAX_EMOTES, true, 4), 4);
  assert.equal(emoteRows(0, MAX_EMOTES, true, 6), 6);
  assert.equal(emoteRows(0, MAX_EMOTES, false, 3), 3);
});

test('rows grow past the room when the emotes need more', () => {
  assert.equal(emoteRows(30, MAX_EMOTES, true, 4), 7);
  assert.equal(emoteRows(30, MAX_EMOTES, false, 4), 6);
  assert.equal(emoteRows(29, MAX_EMOTES, true, 4), 6);
  assert.equal(emoteRows(4, MAX_EMOTES, true, 0), 1);
  assert.equal(emoteRows(5, MAX_EMOTES, true, 0), 2);
  assert.equal(emoteRows(5, MAX_EMOTES, false, 0), 1);
});

test('rows stay between one and ten', () => {
  assert.equal(emoteRows(0, MAX_EMOTES, false, 0), 1);
  assert.equal(emoteRows(7, MAX_EMOTES, true, 40), 10);
  assert.equal(emoteRows(49, MAX_EMOTES, true, 2), 10);
  assert.equal(emoteRows(50, MAX_EMOTES, true, 2), 10);
  assert.equal(emoteRows(60, MAX_EMOTES, true, 2), 10);
});

test('slots fill the rows with emotes, then the add slot, then empties', () => {
  const kinds = emoteSlots(list(7), MAX_EMOTES, true, emoteRows(7, MAX_EMOTES, true, 3)).map((s) => s.kind);
  assert.equal(kinds.length, 15);
  assert.deepEqual(kinds.slice(0, 7), Array(7).fill('emote'));
  assert.equal(kinds[7], 'add');
  assert.deepEqual(kinds.slice(8), Array(7).fill('empty'));
});

test('a grid that grows for the emotes still has the add slot right after them', () => {
  const rows = emoteRows(30, MAX_EMOTES, true, 4);
  const kinds = emoteSlots(list(30), MAX_EMOTES, true, rows).map((s) => s.kind);
  assert.equal(kinds.length, 35);
  assert.equal(kinds.indexOf('add'), 30);
  assert.equal(kinds.filter((k) => k === 'emote').length, 30);
});

test('a row of exactly five emotes gets a new row for the add slot', () => {
  const kinds = emoteSlots(list(5), MAX_EMOTES, true, emoteRows(5, MAX_EMOTES, true, 0)).map((s) => s.kind);
  assert.equal(kinds.length, 10);
  assert.equal(kinds[5], 'add');
});

test('no add slot for non-managers or a full set, at any row count', () => {
  for (const fit of [0, 2, 10]) {
    assert.equal(emoteSlots(list(7), MAX_EMOTES, false, emoteRows(7, MAX_EMOTES, false, fit)).some((s) => s.kind === 'add'), false);
    assert.equal(emoteSlots(list(50), MAX_EMOTES, true, emoteRows(50, MAX_EMOTES, true, fit)).some((s) => s.kind === 'add'), false);
  }
  assert.equal(emoteSlots(list(50), MAX_EMOTES, true, emoteRows(50, MAX_EMOTES, true, 0)).length, 50);
});
