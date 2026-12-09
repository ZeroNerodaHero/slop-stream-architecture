import assert from 'node:assert/strict';
import { test } from 'node:test';

import { NO_SLUGS, keyIn, pathIn, slugIn, withSlugs } from '../src/infra/group-slug-map.ts';

test('a group never renamed is its own slug', () => {
  const map = withSlugs(NO_SLUGS, [{ name: 'bunni-0001', slug: 'bunni-0001' }]);
  assert.equal(keyIn(map, 'bunni-0001'), 'bunni-0001');
  assert.equal(slugIn(map, 'bunni-0001'), 'bunni-0001');
  assert.equal(pathIn(map, 'bunni-0001'), '/groups/bunni-0001');
  assert.equal(keyIn(map, 'unknown'), 'unknown');
  assert.equal(slugIn(map, 'unknown'), 'unknown');
});

test('a renamed group opens by its new slug and keeps its key', () => {
  const map = withSlugs(NO_SLUGS, [{ name: 't4t-7236', slug: 'gay-7236' }]);
  assert.equal(slugIn(map, 't4t-7236'), 'gay-7236');
  assert.equal(keyIn(map, 'gay-7236'), 't4t-7236');
  assert.equal(keyIn(map, 't4t-7236'), 't4t-7236');
  assert.equal(pathIn(map, 't4t-7236', 'general'), '/groups/gay-7236/general');
});

test('every slug a group had still finds it', () => {
  let map = withSlugs(NO_SLUGS, [{ name: 't4t-7236', slug: 'gay-7236' }]);
  map = withSlugs(map, [{ name: 't4t-7236', slug: 'queer-7236' }]);
  assert.equal(keyIn(map, 'gay-7236'), 't4t-7236');
  assert.equal(keyIn(map, 'queer-7236'), 't4t-7236');
  assert.equal(slugIn(map, 't4t-7236'), 'queer-7236');
  map = withSlugs(map, [{ name: 't4t-7236', slug: 't4t-7236' }]);
  assert.equal(slugIn(map, 't4t-7236'), 't4t-7236');
  assert.equal(keyIn(map, 'gay-7236'), 't4t-7236');
});

test('learning nothing new keeps the same map', () => {
  const map = withSlugs(NO_SLUGS, [{ name: 't4t-7236', slug: 'gay-7236' }]);
  assert.equal(withSlugs(map, [{ name: 't4t-7236', slug: 'gay-7236' }]), map);
  assert.equal(withSlugs(map, [{ name: 'x' }, { name: 'y', slug: null }]), map);
});
