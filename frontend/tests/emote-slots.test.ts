import assert from 'node:assert/strict';
import { test } from 'node:test';

import { emoteSlots, type GroupEmote, MAX_EMOTES } from '../src/infra/emote-text.ts';

const emote = (i: number): GroupEmote => ({ id: `id-${i}`, name: `e${i}`, by: 'billy', at: i });
const list = (n: number) => Array.from({ length: n }, (_, i) => emote(i));
const kinds = (n: number, canAdd: boolean) => emoteSlots(list(n), MAX_EMOTES, canAdd).map((slot) => slot.kind);

test('the grid always has the full limit of slots', () => {
  assert.equal(MAX_EMOTES, 50);
  for (const n of [0, 1, 7, 49, 50]) {
    assert.equal(emoteSlots(list(n), MAX_EMOTES, true).length, MAX_EMOTES);
    assert.equal(emoteSlots(list(n), MAX_EMOTES, false).length, MAX_EMOTES);
  }
});

test('the add slot is the first empty slot, right after the emotes', () => {
  assert.equal(kinds(0, true)[0], 'add');
  assert.equal(kinds(7, true).indexOf('add'), 7);
  assert.equal(kinds(49, true).indexOf('add'), 49);
  assert.equal(kinds(7, true).filter((k) => k === 'add').length, 1);
  assert.deepEqual(kinds(7, true).slice(0, 7), Array(7).fill('emote'));
  assert.deepEqual(kinds(7, true).slice(8), Array(42).fill('empty'));
});

test('emotes keep their order in the slots', () => {
  const slots = emoteSlots(list(3), MAX_EMOTES, true);
  assert.deepEqual(
    slots.slice(0, 3).map((slot) => (slot.kind === 'emote' ? slot.emote.name : null)),
    ['e0', 'e1', 'e2']
  );
});

test('no add slot once the grid is full', () => {
  assert.equal(kinds(50, true).includes('add'), false);
  assert.deepEqual(kinds(50, true), Array(50).fill('emote'));
  assert.equal(emoteSlots(list(60), MAX_EMOTES, true).length, MAX_EMOTES);
});

test('no add slot for someone who cannot manage emotes', () => {
  assert.equal(kinds(0, false).includes('add'), false);
  assert.equal(kinds(7, false).includes('add'), false);
  assert.deepEqual(kinds(0, false), Array(50).fill('empty'));
});
