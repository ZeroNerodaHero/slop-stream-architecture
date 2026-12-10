import assert from 'node:assert/strict';
import { test } from 'node:test';

import { favoritesFirst, favoritesInOrder } from '../src/app/home/arrange.ts';

type G = { name: string; favorite?: boolean };

const fetched: G[] = favoritesFirst([{ name: 'a' }, { name: 'b', favorite: true }, { name: 'c' }, { name: 'd' }, { name: 'e' }]);
const rank = new Map(fetched.map((g, at) => [g.name, at]));
const names = (list: G[]) => list.map((g) => g.name);
const mark = (list: G[], name: string, favorite: boolean) => list.map((g) => (g.name === name ? { ...g, favorite } : g));

test('starring moves a group to the starred bucket', () => {
  assert.deepEqual(names(fetched), ['b', 'a', 'c', 'd', 'e']);
  assert.deepEqual(names(favoritesInOrder(mark(fetched, 'd', true), rank)), ['b', 'd', 'a', 'c', 'e']);
});

test('unstar returns a group to its fetched place', () => {
  const starred = favoritesInOrder(mark(fetched, 'd', true), rank);
  assert.deepEqual(names(favoritesInOrder(mark(starred, 'd', false), rank)), names(fetched));
  const two = favoritesInOrder(mark(starred, 'e', true), rank);
  assert.deepEqual(names(two), ['b', 'd', 'e', 'a', 'c']);
  assert.deepEqual(names(favoritesInOrder(mark(two, 'd', false), rank)), ['b', 'e', 'a', 'c', 'd']);
});

test('groups missing from the last fetch keep their place at the end', () => {
  const list = [...fetched, { name: 'z' }, { name: 'y' }];
  assert.deepEqual(names(favoritesInOrder(list, rank)), ['b', 'a', 'c', 'd', 'e', 'z', 'y']);
});
