import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { mediaKey, mediaOf, pictureKey, stepIn, videoKey } from '../src/infra/media-gallery.ts';

const v = (id: string) => ({ id, poster: `${id}-poster` });
const source = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8');

test('the viewer holds only the clicked message, in its order', () => {
  const items = mediaOf({ from: 'bob', avatar: 3, at: 4, images: ['p3', 'p4'], video: v('v2') });
  assert.deepEqual(items.map(mediaKey), ['p:p3', 'p:p4', 'v:v2']);
  assert.deepEqual(items[0]?.sender, { from: 'bob', avatar: 3, at: 4 });
  assert.deepEqual(items[2]?.sender, { from: 'bob', avatar: 3, at: 4 });
});

test('a message with one picture is one item', () => {
  assert.deepEqual(mediaOf({ from: 'ann', at: 1, images: ['p1'] }).map(mediaKey), ['p:p1']);
  assert.deepEqual(mediaOf({ from: 'ann', at: 1, images: null, video: v('v9') }).map(mediaKey), ['v:v9']);
});

test('a repeated picture in one message shows once, a call line shows nothing', () => {
  assert.deepEqual(mediaOf({ from: 'ann', at: 1, images: ['p1', 'p1'] }).map(mediaKey), ['p:p1']);
  assert.deepEqual(mediaOf({ from: 'call', at: 5, images: ['p9'], call: { kind: 'missed' } }), []);
  assert.equal(mediaOf({ from: 'ann', avatar: undefined, at: 1, images: ['p1'] })[0]?.sender?.avatar, null);
});

test('stepping stays inside the message and wraps', () => {
  const items = mediaOf({ from: 'bob', at: 4, images: ['p3'], video: v('v2') });
  assert.equal(stepIn(items, pictureKey('p3'), 1), videoKey('v2'));
  assert.equal(stepIn(items, videoKey('v2'), 1), pictureKey('p3'));
  assert.equal(stepIn(items, pictureKey('p3'), -1), videoKey('v2'));
  assert.equal(stepIn(items, 'p:nope', 1), null);
  assert.equal(stepIn([], 'p:p1', 1), null);
});

test('every chat opens the viewer per message, never per conversation', () => {
  for (const path of ['shared-components/ChatPanel.tsx', 'shared-components/FriendChat.tsx', 'app/explore/ServerRoom.tsx']) {
    const code = source(path);
    assert.match(code, /<MediaGallery line=\{/, path);
    assert.doesNotMatch(code, /galleryOf|items=\{media\}/, path);
  }
  assert.match(source('shared-components/MediaGallery.tsx'), /onStep=\{items\.length < 2 \? undefined/);
});

test('one item means no counter, no arrows and no key paging', () => {
  const view = source('shared-components/MediaView.tsx');
  assert.match(view, /const many = items\.length > 1 && !!onStep;/);
  assert.match(view, /if \(!many \|\| !onStep/);
  assert.match(view, /\{many && onStep && \(/);
});

test('chat media opens on click with a label and no hover tip', () => {
  const panel = source('shared-components/ChatPanel.tsx');
  const video = source('shared-components/ChatVideoPlayer.tsx');
  const embeds = source('shared-components/ChatEmbeds.tsx');
  assert.doesNotMatch(panel + video + embeds, /see it full size|play it here|content="play"/);
  assert.match(panel, /'open image'/);
  assert.match(video, /aria-label="play video"/);
  assert.doesNotMatch(video, /Tooltip/);
  assert.match(embeds, /aria-label=\{`play the \$\{name\} video`\}/);
});
