import assert from 'node:assert/strict';
import { test } from 'node:test';

import { groupShareUrl } from '../src/infra/group-share.ts';

test('the share url is the group page on this site', () => {
  assert.equal(groupShareUrl('https://nodentity.xyz', 't4t-7236'), 'https://nodentity.xyz/groups/t4t-7236');
});

test('a trailing slash on the origin does not double up', () => {
  assert.equal(groupShareUrl('https://nodentity.xyz/', 't4t'), 'https://nodentity.xyz/groups/t4t');
});

test('odd characters in the slug are escaped', () => {
  assert.equal(groupShareUrl('https://nodentity.xyz', 'a b/c'), 'https://nodentity.xyz/groups/a%20b%2Fc');
});
