import assert from 'node:assert/strict';
import { test } from 'node:test';

import { galleryOf, mediaKey, pictureKey, stepIn, videoKey } from '../src/infra/media-gallery.ts';

const v = (id: string) => ({ id, poster: `${id}-poster` });

const lines = [
  { from: 'ann', avatar: 3, at: 1, images: ['p1', 'p2'] },
  { from: 'bob', at: 2, images: [], video: v('v1') },
  { from: 'ann', avatar: 3, at: 3, images: [] },
  { from: 'bob', at: 4, images: ['p3'], video: v('v2') },
  { from: 'call', at: 5, images: ['p9'], call: { kind: 'missed' } },
  { from: 'ann', at: 6, images: ['p1'] }
];

test('the gallery is every picture and video in the conversation, in order, once', () => {
  const items = galleryOf(lines);
  assert.deepEqual(items.map(mediaKey), ['p:p1', 'p:p2', 'v:v1', 'p:p3', 'v:v2']);
  assert.deepEqual(items[0]?.sender, { from: 'ann', avatar: 3, at: 1 });
  assert.deepEqual(items[2]?.sender, { from: 'bob', avatar: null, at: 2 });
});

test('stepping wraps around and crosses messages', () => {
  const items = galleryOf(lines);
  assert.equal(stepIn(items, pictureKey('p2'), 1), videoKey('v1'));
  assert.equal(stepIn(items, videoKey('v2'), 1), pictureKey('p1'));
  assert.equal(stepIn(items, pictureKey('p1'), -1), videoKey('v2'));
  assert.equal(stepIn(items, 'p:nope', 1), null);
  assert.equal(stepIn([], 'p:p1', 1), null);
});

test('lines without images still count', () => {
  assert.deepEqual(galleryOf([{ from: 'x', at: 1, images: null, video: v('v9') }]).map(mediaKey), ['v:v9']);
});
