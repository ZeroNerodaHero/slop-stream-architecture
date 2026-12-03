import assert from 'node:assert/strict';
import { test } from 'node:test';

import { dmUnread, groupUnread, mutesOf, unreadLabel, unreadText } from '../src/infra/unread.ts';

test('counts read 1 to 99 and 99+ above that', () => {
  assert.equal(unreadText(1), '1');
  assert.equal(unreadText(42), '42');
  assert.equal(unreadText(99), '99');
  assert.equal(unreadText(100), '99+');
  assert.equal(unreadText(5000), '99+');
  assert.equal(unreadLabel(3), '3 unread');
  assert.equal(unreadLabel(250), '250 unread');
});

const note = (room: string, read = false, kind = 'chat') => ({ kind, read, room });

test('a group counts its unread chat and mention notifications', () => {
  const counts = groupUnread([note('a/general'), note('a/memes', false, 'mention'), note('b/general'), note('a/old', true), { kind: 'dm', read: false, room: null }, { kind: 'live', read: false }], new Map());
  assert.equal(counts.get('a'), 2);
  assert.equal(counts.get('b'), 1);
  assert.equal(counts.size, 2);
});

test('muted channels are left out and a fully muted group has no count', () => {
  const notes = [note('a/general'), note('a/memes'), note('a/memes', false, 'mention'), note('b/clips')];
  const counts = groupUnread(notes, new Map([['a', ['memes']], ['b', ['clips']]]));
  assert.equal(counts.get('a'), 1);
  assert.equal(counts.has('b'), false);
});

test('reading a channel clears its count', () => {
  const before = [note('a/general'), note('a/memes')];
  assert.equal(groupUnread(before, new Map()).get('a'), 2);
  const after = before.map((n) => (n.room === 'a/general' ? { ...n, read: true } : n));
  assert.equal(groupUnread(after, new Map()).get('a'), 1);
  assert.equal(groupUnread(after.map((n) => ({ ...n, read: true })), new Map()).has('a'), false);
});

test('the open room mutes win over the stale server list', () => {
  const mutes = mutesOf([{ name: 'a', muted: ['general'] }, { name: 'b' }], { name: 'a', muted: [] });
  assert.deepEqual(mutes.get('a'), []);
  assert.equal(mutes.has('b'), false);
  assert.equal(groupUnread([note('a/general')], mutes).get('a'), 1);
});

test('dm counts drop to nothing once read', () => {
  assert.equal(dmUnread([{ name: 'eve', unread: 3 }]).get('eve'), 3);
  assert.equal(dmUnread([{ name: 'eve', unread: 0 }]).has('eve'), false);
});
