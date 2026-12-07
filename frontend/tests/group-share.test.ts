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

test('share card units scale with the preview width', async () => {
  const { shareUnit, SHARE_CARD } = await import('../src/shared-components/group-card.ts');
  assert.equal(shareUnit(SHARE_CARD.width), '100cqw');
  assert.equal(shareUnit(600), '50cqw');
  assert.equal(shareUnit(SHARE_CARD.nameSize), '6.6667cqw');
});
