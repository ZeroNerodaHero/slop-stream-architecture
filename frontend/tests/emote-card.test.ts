import assert from 'node:assert/strict';
import { test } from 'node:test';

import { emoteCardWords, emotePickerEmpty } from '../src/infra/emote-text.ts';
import { emoteGroupInk } from '../src/infra/group-ink.ts';
import { contrast, DARK, fromHex, PAPER, READABLE } from '../src/infra/theme.ts';

const ID = '0b7c6c1e-4f0a-4c1e-9d55-6a1f5d3e2b10';

test('the hover card names the emote and links its group', () => {
  const words = emoteCardWords('old', { id: ID, name: 'pog', group: 'miata', by: 'ann', badge: { name: 'miata', badge: 'mia', color: '#3355aa' } });
  assert.deepEqual(words, { name: ':pog:', group: 'miata', href: '/groups/miata' });
});

test('an old line from another group still says where its emote is from', () => {
  const words = emoteCardWords('kek', { id: ID, name: 'kek', group: 'other group' });
  assert.equal(words.group, 'other group');
  assert.equal(words.href, '/groups/other%20group');
});

test('before the lookup lands the card shows the typed name alone', () => {
  assert.deepEqual(emoteCardWords('pog', undefined), { name: ':pog:', group: null, href: null });
});

test('the group name is in the group ink only when it reads', () => {
  for (const bg of [PAPER.backgroundSecondary, DARK.backgroundSecondary]) {
    const ink = emoteGroupInk('#e05599', bg);
    assert.ok(ink, 'a mid pink reads on both');
    assert.ok(contrast(fromHex(ink), bg) >= READABLE);
  }
  assert.equal(emoteGroupInk('#ffff00', PAPER.backgroundSecondary), null, 'yellow on paper falls back to the text colour');
  assert.equal(emoteGroupInk(null, DARK.backgroundSecondary), null);
  assert.equal(emoteGroupInk('not a colour', DARK.backgroundSecondary), null);
});

test('the empty picker says why, in eight words or fewer', () => {
  for (const words of [emotePickerEmpty(null), emotePickerEmpty('miata')]) {
    assert.equal(words, words.toLowerCase());
    assert.ok(words.split(' ').length <= 8, words);
  }
  assert.notEqual(emotePickerEmpty(null), emotePickerEmpty('miata'));
});
