import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { imageFiles, isPictureFile, mediaFiles } from '../src/infra/file-drop.ts';
import { brandsOf, isHeic, isHeicHead, isHeicName, isHeicType } from '../src/infra/heic.ts';
import { assetType, encodeTypes, keepsFile, KEPT_TYPES, oneAtATime, SHRINK_STEPS, shrinkSize } from '../src/infra/picture.ts';

const src = (file: string) => readFileSync(join(import.meta.dirname, '../src', file), 'utf8');
const IPHONE_HEAD = new Uint8Array([
  0, 0, 0, 32, 102, 116, 121, 112, 104, 101, 105, 99, 0, 0, 0, 0, 109, 105, 102, 49, 109, 105, 97, 102, 77, 105, 72, 66, 104, 101, 105, 99, 0, 0, 10, 98, 109, 101, 116,
  97
]);
const ftyp = (major: string, ...compatible: string[]) => {
  const body = [major, '\0\0\0\0', ...compatible].join('');
  const size = 8 + body.length;
  return new Uint8Array([0, 0, 0, size, ...'ftyp'.split('').map((c) => c.charCodeAt(0)), ...body.split('').map((c) => c.charCodeAt(0))]);
};
const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70]);

test('an iphone heic is known by its bytes', () => {
  assert.deepEqual(brandsOf(IPHONE_HEAD), ['heic', 'mif1', 'miaf', 'MiHB', 'heic']);
  assert.equal(isHeicHead(IPHONE_HEAD), true);
  assert.equal(isHeicHead(ftyp('heix', 'mif1')), true);
  assert.equal(isHeicHead(ftyp('hevc', 'msf1')), true);
  assert.equal(isHeicHead(ftyp('mif1', 'heic')), true);
});

test('avif, mp4 and jpeg are not heic', () => {
  assert.equal(isHeicHead(ftyp('avif', 'mif1', 'miaf')), false);
  assert.equal(isHeicHead(ftyp('mif1', 'avif')), false);
  assert.equal(isHeicHead(ftyp('isom', 'mp41')), false);
  assert.equal(isHeicHead(ftyp('qt  ')), false);
  assert.equal(isHeicHead(jpeg), false);
  assert.equal(isHeicHead(new Uint8Array()), false);
});

test('heic types and names are known', () => {
  for (const type of ['image/heic', 'image/heif', 'IMAGE/HEIC', 'image/heic-sequence']) assert.equal(isHeicType(type), true, type);
  for (const type of ['', 'image/jpeg', 'image/avif', 'video/quicktime']) assert.equal(isHeicType(type), false, type);
  for (const name of ['IMG_0001.HEIC', 'a.heic', 'b.heif', 'c.hif']) assert.equal(isHeicName(name), true, name);
  for (const name of ['a.jpg', 'heic.png', 'a.heic.txt']) assert.equal(isHeicName(name), false, name);
});

test('a heic with no type and no name is still caught by its bytes', async () => {
  assert.equal(await isHeic(new File([IPHONE_HEAD], 'paste', { type: '' })), true);
  assert.equal(await isHeic(new Blob([IPHONE_HEAD])), true);
  assert.equal(await isHeic(new File(['x'], 'IMG_1.HEIC', { type: '' })), true);
  assert.equal(await isHeic(new File(['x'], 'x', { type: 'image/heif' })), true);
  assert.equal(await isHeic(new File([jpeg], 'IMG_1.JPG', { type: 'image/jpeg' })), false);
});

test('drops and pastes keep pictures that came with no type', () => {
  const heic = new File([IPHONE_HEAD], 'IMG_2.HEIC', { type: '' });
  const plain = new File(['x'], 'IMG_3.jpeg', { type: '' });
  const typed = new File(['x'], 'a', { type: 'image/heic' });
  const text = new File(['x'], 'notes.txt', { type: '' });
  const clip = new File(['x'], 'clip.mov', { type: '' });
  assert.equal(isPictureFile(heic), true);
  assert.equal(isPictureFile(plain), true);
  assert.equal(isPictureFile(typed), true);
  assert.equal(isPictureFile(text), false);
  assert.deepEqual(imageFiles([heic, text, typed]), [heic, typed]);
  assert.deepEqual(mediaFiles([heic, text, clip]), [heic, clip]);
});

test('a heic is never kept as it is and becomes a jpeg', () => {
  const heic = new File([IPHONE_HEAD], 'IMG.HEIC', { type: 'image/heic' });
  const whole = { x: 0, y: 0, w: 100, h: 100 };
  const scene = { title: 'x', size: null, qualities: [0.9], max: 1024 * 1024 };
  assert.equal(keepsFile(scene, heic, whole, 100, 100, 0), false);
  assert.equal(keepsFile(scene, new File(['x'], 'a.png', { type: 'image/png' }), whole, 100, 100, 0), true);
  assert.equal(assetType(heic), 'image/jpeg');
  assert.equal(assetType(new File(['x'], 'a', { type: '' })), 'image/jpeg');
  assert.equal(assetType(new File(['x'], 'a', { type: 'image/png' })), 'image/png');
  assert.equal(assetType(new File(['x'], 'a', { type: 'image/webp' })), 'image/webp');
  assert.equal(KEPT_TYPES.includes('image/heic'), false);
});

test('a picture only shrinks once every quality fails, and never grows', () => {
  assert.equal(SHRINK_STEPS[0], 1);
  assert.deepEqual(shrinkSize(4032, 3024, 1), { width: 4032, height: 3024 });
  assert.deepEqual(shrinkSize(8064, 6048, 1), { width: 4096, height: 3072 });
  assert.deepEqual(shrinkSize(8064, 6048, 0.5), { width: 2048, height: 1536 });
  assert.deepEqual(shrinkSize(3, 1, 0.35), { width: 1, height: 1 });
  for (let i = 1; i < SHRINK_STEPS.length; i++) assert.ok(SHRINK_STEPS[i]! < SHRINK_STEPS[i - 1]!);
});

test('safari, which cannot write webp, goes straight to jpeg', () => {
  assert.deepEqual(encodeTypes(true), ['image/webp', 'image/jpeg']);
  assert.deepEqual(encodeTypes(false), ['image/jpeg']);
});

test('pictures are made one at a time so a phone keeps its canvas memory', async () => {
  const seen: string[] = [];
  let busy = 0;
  let most = 0;
  const job =
    (name: string, fail = false) =>
    async () => {
      busy += 1;
      most = Math.max(most, busy);
      seen.push(`${name} in`);
      await new Promise((r) => setTimeout(r, 5));
      seen.push(`${name} out`);
      busy -= 1;
      if (fail) throw new Error(name);
      return name;
    };
  const out = await Promise.allSettled([oneAtATime(job('a')), oneAtATime(job('b', true)), oneAtATime(job('c'))]);
  assert.equal(most, 1);
  assert.deepEqual(seen, ['a in', 'a out', 'b in', 'b out', 'c in', 'c out']);
  assert.deepEqual(
    out.map((o) => o.status),
    ['fulfilled', 'rejected', 'fulfilled']
  );
});

test('every picture path opens files through the heic aware reader', () => {
  assert.doesNotMatch(src('shared-components/CropDialog.tsx'), /createImageBitmap\(file\)/);
  assert.match(src('shared-components/CropDialog.tsx'), /openPicture\(file\)/);
  assert.match(src('infra/picture.ts'), /import\('\.\/heic-decode\.ts'\)/);
  assert.doesNotMatch(src('infra/picture.ts'), /from '\.\/heic-decode/);
  assert.match(src('shared-components/about/AboutEditor.tsx'), /fitPicture\(file, ABOUT_PICTURE_MAX\)/);
  for (const file of ['app/explore/EmotesSection.tsx', 'shared-components/live/modules/Sources.tsx'])
    assert.match(src(file), /image\/heic,image\/heif,\.heic,\.heif/, file);
});

test('the heic decoder is pinned to an exact version', () => {
  const pkg = JSON.parse(readFileSync(join(import.meta.dirname, '../package.json'), 'utf8')) as { dependencies: Record<string, string> };
  assert.match(pkg.dependencies['libheif-js'] ?? '', /^\d+\.\d+\.\d+$/);
});
