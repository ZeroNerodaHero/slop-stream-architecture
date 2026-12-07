import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { avatarSaveOf, firstChoice } from '../src/infra/avatar-pick.ts';

const src = (file: string) => readFileSync(join(import.meta.dirname, '../src', file), 'utf8');
const crop = new Blob(['jpeg'], { type: 'image/jpeg' });

test('the saved picture is picked first', () => {
  assert.equal(firstChoice(3), 'yours');
  assert.equal(firstChoice(null), 'generated');
});

test('save stays off until the pick differs from what is saved', () => {
  assert.deepEqual(avatarSaveOf(3, 'yours', null), { kind: 'none' });
  assert.deepEqual(avatarSaveOf(null, 'generated', null), { kind: 'none' });
  assert.deepEqual(avatarSaveOf(null, 'generated', crop), { kind: 'none' });
});

test('a new crop picked as yours uploads it', () => {
  assert.deepEqual(avatarSaveOf(null, 'yours', crop), { kind: 'upload', picture: crop });
  assert.deepEqual(avatarSaveOf(3, 'yours', crop), { kind: 'upload', picture: crop });
});

test('generated over an upload removes the upload', () => {
  assert.deepEqual(avatarSaveOf(3, 'generated', null), { kind: 'remove' });
  assert.deepEqual(avatarSaveOf(3, 'generated', crop), { kind: 'remove' });
});

test('the dialog saves through saveMyAvatar and removeMyAvatar and only says its six words', () => {
  const dialog = src('shared-components/AvatarDialog.tsx');
  assert.match(dialog, /plan\.kind === 'upload' \? await saveMyAvatar\(plan\.picture\) : await removeMyAvatar\(\)/);
  assert.match(dialog, /dialog\.showModal\(\)/);
  assert.match(dialog, /SHEET_DIALOG/);
  const words = [...dialog.matchAll(/>\s*([a-z][a-z ]*?)\s*<\//g)].map((m) => m[1]);
  assert.deepEqual([...new Set(words)].sort(), ['cancel', 'generated', 'picture', 'save', 'upload', 'yours']);
  assert.doesNotMatch(dialog, /\btitle=|shadow|ring-|z-\d|zIndex|^\s*\/\/|\{\/\*|^\s*\/\*/m);
});

test('the profile avatar opens the dialog and the red remove is gone', () => {
  const tab = src('shared-components/user-modal/ProfileTab.tsx');
  assert.match(tab, /id="profile-avatar-open"/);
  assert.match(tab, /<AvatarDialog /);
  assert.doesNotMatch(tab, /PicturePick|profile-avatar-remove|removeMyAvatar/);
});
