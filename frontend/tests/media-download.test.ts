import assert from 'node:assert/strict';
import { test } from 'node:test';

import { baseOf, DOWNLOAD_FORMATS, extOf, fileName, IMAGE_FORMATS, mimeOf, needsBackdrop, qualityOf } from '../src/infra/media-download.ts';

test('every image format has a mime and comes back to its extension', () => {
  assert.deepEqual([...IMAGE_FORMATS], ['png', 'jpg', 'webp']);
  assert.deepEqual([...DOWNLOAD_FORMATS], ['png', 'jpg', 'webp', 'original']);
  assert.equal(mimeOf('png'), 'image/png');
  assert.equal(mimeOf('jpg'), 'image/jpeg');
  assert.equal(mimeOf('webp'), 'image/webp');
  for (const format of IMAGE_FORMATS) assert.equal(extOf(mimeOf(format)), format);
});

test('extOf maps uploads and falls back', () => {
  assert.equal(extOf('image/webp'), 'webp');
  assert.equal(extOf('IMAGE/JPEG; charset=binary'), 'jpg');
  assert.equal(extOf('image/gif'), 'gif');
  assert.equal(extOf('video/mp4'), 'mp4');
  assert.equal(extOf('video/webm'), 'webm');
  assert.equal(extOf('application/x-what'), 'bin');
  assert.equal(extOf(null, 'jpg'), 'jpg');
});

test('lossy formats use 0.92, png none, and only jpg gets a white backdrop', () => {
  assert.equal(qualityOf('jpg'), 0.92);
  assert.equal(qualityOf('webp'), 0.92);
  assert.equal(qualityOf('png'), undefined);
  assert.equal(needsBackdrop('jpg'), true);
  assert.equal(needsBackdrop('png'), false);
  assert.equal(needsBackdrop('webp'), false);
});

test('file names keep the original base or use slop-<id>', () => {
  assert.equal(fileName('holiday photo.HEIC', 'x', 'png'), 'holiday photo.png');
  assert.equal(fileName('/tmp/a/b/cat.jpeg', 'x', 'webp'), 'cat.webp');
  assert.equal(fileName(null, '6b1e0c3a-7c2d-4e5f-9a10-11b12c13d14e', 'jpg'), 'slop-6b1e0c3a-7c2d-4e5f-9a10-11b12c13d14e.jpg');
  assert.equal(fileName('', 'abc', '.MP4'), 'slop-abc.mp4');
  assert.equal(fileName('<script>.png', 'abc', 'png'), 'script.png');
  assert.equal(fileName('...', '../../etc', 'png'), 'slop-etc.png');
  assert.equal(baseOf('a'.repeat(200) + '.png')?.length, 80);
  assert.equal(baseOf(undefined), null);
});
