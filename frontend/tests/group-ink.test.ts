import assert from 'node:assert/strict';
import { test } from 'node:test';

import { GROUP_INKS, autoInk, cleanInk, groupInk } from '../src/infra/group-ink.ts';
import { contrast, fromHex } from '../src/infra/theme.ts';

test('no text color means the readable pick on the background', () => {
  assert.equal(groupInk('#5865f2'), '#fff');
  assert.equal(groupInk('#5865f2', null), '#fff');
  assert.equal(groupInk('#5865f2', undefined), '#fff');
  assert.equal(groupInk('#f2cc60', null), '#000');
  assert.equal(groupInk('#ffffff', null), '#000');
  assert.equal(groupInk('#000000', null), '#fff');
  for (const bg of ['#5865f2', '#f85149', '#3fb950', '#f2cc60', '#bc8cff', '#ff9f43', '#39d2c0', '#ff6bcb']) {
    const ink = autoInk(bg);
    const other = ink === '#fff' ? '#000' : '#fff';
    assert.ok(contrast(fromHex(bg), fromHex(ink)) >= contrast(fromHex(bg), fromHex(other)), bg);
  }
});

test('a set text color wins over the auto pick', () => {
  assert.equal(groupInk('#5865f2', '#000000'), '#000000');
  assert.equal(groupInk('#f2cc60', '#FFFFFF'), '#ffffff');
  assert.equal(groupInk('#5865f2', '#f2cc60'), '#f2cc60');
});

test('a bad text color falls back to auto', () => {
  for (const bad of ['', 'auto', 'white', '#fff', '000000', '#12345g', '#ffffff" onload="x']) {
    assert.equal(cleanInk(bad), null, bad);
    assert.equal(groupInk('#5865f2', bad), '#fff', bad);
  }
  assert.equal(cleanInk(' #ABCDEF '), '#abcdef');
});

test('white and black are on offer', () => {
  assert.deepEqual(
    GROUP_INKS.map((i) => i.hex),
    ['#ffffff', '#000000']
  );
});
