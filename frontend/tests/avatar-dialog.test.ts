import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { avatarSaveOf, firstChoice } from '../src/infra/avatar-pick.ts';

const src = (file: string) => readFileSync(join(import.meta.dirname, '../src', file), 'utf8');
const crop = new Blob(['jpeg'], { type: 'image/jpeg' });

test('the picture in use is picked first', () => {
  assert.equal(firstChoice(3), 'yours');
  assert.equal(firstChoice(null), 'generated');
});

test('save stays off until the pick differs from what is in use', () => {
  assert.deepEqual(avatarSaveOf(3, 3, 'yours', null), { kind: 'none' });
  assert.deepEqual(avatarSaveOf(null, 3, 'generated', null), { kind: 'none' });
  assert.deepEqual(avatarSaveOf(null, null, 'generated', null), { kind: 'none' });
  assert.deepEqual(avatarSaveOf(null, null, 'generated', crop), { kind: 'none' });
  assert.deepEqual(avatarSaveOf(null, null, 'yours', null), { kind: 'none' });
});

test('a new crop picked as yours uploads it', () => {
  assert.deepEqual(avatarSaveOf(null, null, 'yours', crop), { kind: 'upload', picture: crop });
  assert.deepEqual(avatarSaveOf(3, 3, 'yours', crop), { kind: 'upload', picture: crop });
  assert.deepEqual(avatarSaveOf(null, 3, 'yours', crop), { kind: 'upload', picture: crop });
});

test('generated over the upload in use switches to generated and keeps the upload', () => {
  assert.deepEqual(avatarSaveOf(3, 3, 'generated', null), { kind: 'use', pick: 'generated' });
  assert.deepEqual(avatarSaveOf(3, 3, 'generated', crop), { kind: 'use', pick: 'generated' });
});

test('yours with the kept upload and no new crop switches back to it', () => {
  assert.deepEqual(avatarSaveOf(null, 3, 'yours', null), { kind: 'use', pick: 'custom' });
});

test('the dialog saves through saveMyAvatar and pickMyAvatar and only says its six words', () => {
  const dialog = src('shared-components/AvatarDialog.tsx');
  assert.match(dialog, /plan\.kind === 'upload' \? await sendAvatar\(plan\.picture\) : await pickMyAvatar\(plan\.pick\)/);
  assert.match(dialog, /saveMyAvatar\(picture, onProgress\)/);
  assert.match(dialog, /hasYours = fresh !== null \|\| custom !== null/);
  assert.match(dialog, /<Avatar name=\{name\} version=\{custom\}/);
  assert.doesNotMatch(dialog, /removeMyAvatar|deleteAvatar/);
  assert.match(dialog, /dialog\.showModal\(\)/);
  assert.match(dialog, /SHEET_DIALOG/);
  const words = [...dialog.matchAll(/>\s*([a-z][a-z ]*?)\s*<\//g)].map((m) => m[1]);
  assert.deepEqual([...new Set(words)].sort(), ['cancel', 'generated', 'picture', 'save', 'upload', 'yours']);
  assert.doesNotMatch(dialog, /\btitle=|shadow|ring-|z-\d|zIndex|^\s*\/\/|\{\/\*|^\s*\/\*/m);
});

test('the profile avatar opens the dialog with the kept upload and the red remove is gone', () => {
  const tab = src('shared-components/user-modal/ProfileTab.tsx');
  assert.match(tab, /id="profile-avatar-open"/);
  assert.match(tab, /<AvatarDialog name=\{name\} version=\{avatar\} custom=\{customAvatar\}/);
  assert.doesNotMatch(tab, /PicturePick|profile-avatar-remove|removeMyAvatar/);
});

test('the owner read fills the kept upload and the switch goes through avatar/use', () => {
  const atoms = src('infra/atoms/profile-atoms.ts');
  const api = src('infra/api.ts');
  assert.match(atoms, /await api\.avatarInUse\(name\)/);
  assert.match(atoms, /await api\.useAvatar\(name, pick\)/);
  assert.match(api, /'PUT', `\/api\/streamers\/\$\{name\}\/avatar\/use`, \{ use: pick \}/);
});
