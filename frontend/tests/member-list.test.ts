import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { findMembers, orderOf, sortMembers } from '../src/infra/member-list.ts';

const ROSTER = [
  { name: 'zed', owner: false, joined: 30 },
  { name: 'Amy', owner: false, joined: 10 },
  { name: 'bob', owner: true, joined: 20 },
  { name: 'amber', owner: false, joined: 40 },
  { name: 'cara', owner: true, joined: 5 }
];

const names = (list: { name: string }[]) => list.map((m) => m.name);

test('owners come first under every order', () => {
  assert.deepEqual(names(sortMembers(ROSTER, 'name')), ['bob', 'cara', 'amber', 'Amy', 'zed']);
  assert.deepEqual(names(sortMembers(ROSTER, 'newest')), ['bob', 'cara', 'amber', 'zed', 'Amy']);
  assert.deepEqual(names(sortMembers(ROSTER, 'oldest')), ['cara', 'bob', 'Amy', 'zed', 'amber']);
});

test('an unknown order falls back to name', () => {
  assert.equal(orderOf(undefined), 'name');
  assert.equal(orderOf('weird'), 'name');
  assert.equal(orderOf('newest'), 'newest');
  assert.deepEqual(names(sortMembers(ROSTER, 'weird')), names(sortMembers(ROSTER, 'name')));
});

test('search matches names as typed, case aside, and keeps the order', () => {
  const sorted = sortMembers(ROSTER, 'name');
  assert.deepEqual(names(findMembers(sorted, 'AM')), ['amber', 'Amy']);
  assert.deepEqual(names(findMembers(sorted, '  b ')), ['bob', 'amber']);
  assert.deepEqual(names(findMembers(sorted, '')), names(sorted));
  assert.deepEqual(findMembers(sorted, 'nobody'), []);
});

test('the members tab has no header copy left', () => {
  const src = readFileSync(join(import.meta.dirname, '../src/app/explore/ServerRoom.tsx'), 'utf8');
  for (const gone of ['who is in, owners first.', 'then by', 'title="members"']) assert.equal(src.includes(gone), false, gone);
  assert.match(src, /id="manage-members-search"/);
  assert.match(src, /id="member-order"/);
});
