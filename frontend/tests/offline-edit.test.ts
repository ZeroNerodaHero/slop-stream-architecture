import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  canEditOffline,
  MAX_OFFLINE_NOTE_CHARS,
  type OfflineApi,
  offlineDirty,
  offlinePictureUrl,
  pictureAfter,
  previewPictureUrl,
  saveOfflineScreen
} from '../src/infra/offline-edit.ts';
import { STACK_IDS } from '../src/infra/window-stack.ts';

const read = (path: string) => readFileSync(join(import.meta.dirname, '../src', path), 'utf8');
const watch = read('app/watch/WatchPage.tsx');
const edit = read('app/watch/OfflineEdit.tsx');
const settings = read('shared-components/user-modal/ProfileTab.tsx');
const profile = read('infra/atoms/profile-atoms.ts');

function fakeApi(fail: Partial<Record<keyof OfflineApi, string>> = {}) {
  const calls: string[] = [];
  const api: OfflineApi = {
    saveOffline: async (name, picture) => {
      calls.push(`picture ${name} ${picture.size}`);
      if (fail.saveOffline) throw new Error(fail.saveOffline);
      return { offline: 7 };
    },
    deleteOffline: async (name) => {
      calls.push(`remove ${name}`);
      if (fail.deleteOffline) throw new Error(fail.deleteOffline);
      return null;
    },
    saveOfflineNote: async (name, note) => {
      calls.push(`note ${name} ${note}`);
      if (fail.saveOfflineNote) throw new Error(fail.saveOfflineNote);
      return { offline_note: note };
    }
  };
  return { api, calls };
}

const why = (err: unknown) => (err instanceof Error ? err.message : 'oops');

test('only the signed-in owner of an offline page can edit it', () => {
  assert.equal(canEditOffline('billy', 'billy', 'waiting', false), true);
  assert.equal(canEditOffline('mallory', 'billy', 'waiting', false), false);
  assert.equal(canEditOffline(null, 'billy', 'waiting', false), false);
  assert.equal(canEditOffline(null, '', 'waiting', false), false);
  assert.equal(canEditOffline('billy', 'billy', 'watching', false), false);
  assert.equal(canEditOffline('billy', 'billy', 'connecting', false), false);
  assert.equal(canEditOffline('billy', 'billy', 'loading', false), false);
  assert.equal(canEditOffline('billy', 'billy', 'waiting', true), false);
});

test('the watch page draws the edit button only behind the owner check, inside the offline player', () => {
  const frame = watch.slice(watch.indexOf('<div id="profile"'), watch.indexOf('<SceneView'));
  assert.match(frame, /\{canEditOffline\(me, name, phase, expecting\) && <OfflineEdit /);
  assert.equal(watch.match(/<OfflineEdit /g)?.length, 1);
  assert.match(frame, /className=\{cn\('group\/offline relative'/);
  assert.match(watch, /const me = useAtomValue\(meAtom\) \?\? null;/);
});

test('the edit button is icon-only, fades in on hover or focus and stays on for touch and phones', () => {
  assert.match(edit, /inline-flex size-8 items-center justify-center rounded-control border border-white\/15 bg-black\/70 text-white/);
  assert.match(edit, /opacity-0 transition-\[opacity,transform\] duration-150/);
  assert.match(edit, /group-hover\/offline:opacity-100 group-focus-within\/offline:opacity-100 max-md:opacity-100 \[@media\(hover:none\)\]:opacity-100/);
  assert.doesNotMatch(edit, /title=/);
  assert.match(edit, /<Tooltip content="edit offline screen">\s*<button/);
  assert.match(edit, /aria-label="edit offline screen"/);
  assert.match(edit, /<RiImageEditLine aria-hidden size=\{14\} \/>\s*<\/button>/);
  assert.match(edit, /active:scale-\[0\.97\]/);
});

test('the popover stacks through the window stack with a 1px border and no shadow, ring, title or comment', () => {
  assert.ok(STACK_IDS.includes('offline-edit'));
  assert.match(edit, /useStackedWindow\(panel, 'offline-edit', open\)/);
  assert.match(edit, /w-80 .*rounded-panel border border-primaryStroke bg-backgroundSecondary/);
  assert.doesNotMatch(edit, /\bz-\[|\bz-\d|zIndex|shadow|\bring-|title=|<select|\/\/ |\/\*(?!")/);
  assert.match(edit, /placeholder="note"/);
  assert.match(edit, /aria-live="polite"/);
});

test('settings no longer has the offline screen section, and keeps status and username', () => {
  assert.doesNotMatch(settings, /offline screen|profile-offline|OfflineNote|saveMyOffline|removeMyOffline/);
  assert.match(settings, /<Block title="status"/);
  assert.match(settings, /<Block title="username"/);
  assert.doesNotMatch(profile, /saveMyOffline|removeMyOffline|profileOffline/);
});

test('nothing changed means nothing to save', () => {
  const before = { offline: 3, note: 'back soon' };
  assert.equal(offlineDirty(before, { kind: 'keep' }, 'back soon'), false);
  assert.equal(offlineDirty(before, { kind: 'keep' }, '  back soon '), false);
  assert.equal(offlineDirty(before, { kind: 'keep' }, 'back later'), true);
  assert.equal(offlineDirty(before, { kind: 'remove' }, 'back soon'), true);
  assert.equal(offlineDirty({ offline: null, note: '' }, { kind: 'remove' }, ''), false);
  assert.equal(offlineDirty(before, { kind: 'set', picture: new Blob(['x']) }, 'back soon'), true);
});

test('remove shows only while a picture would be set', () => {
  assert.equal(pictureAfter({ offline: 3, note: '' }, { kind: 'keep' }), true);
  assert.equal(pictureAfter({ offline: null, note: '' }, { kind: 'keep' }), false);
  assert.equal(pictureAfter({ offline: 3, note: '' }, { kind: 'remove' }), false);
  assert.equal(pictureAfter({ offline: null, note: '' }, { kind: 'set', picture: new Blob(['x']) }), true);
});

test('save uploads the picture and the trimmed note, and hands back the new screen', async () => {
  const { api, calls } = fakeApi();
  const result = await saveOfflineScreen(api, 'billy', { offline: 3, note: 'old' }, { kind: 'set', picture: new Blob(['abcd']) }, '  new note ', why);
  assert.deepEqual(result, { screen: { offline: 7, note: 'new note' }, error: null });
  assert.deepEqual(calls, ['picture billy 4', 'note billy new note']);
});

test('save removes the picture and skips an unchanged note', async () => {
  const { api, calls } = fakeApi();
  const result = await saveOfflineScreen(api, 'billy', { offline: 3, note: 'same' }, { kind: 'remove' }, 'same', why);
  assert.deepEqual(result, { screen: { offline: null, note: 'same' }, error: null });
  assert.deepEqual(calls, ['remove billy']);
});

test('a refused picture saves nothing and hands the reason to the picture', async () => {
  const { api, calls } = fakeApi({ saveOffline: 'that picture was flagged' });
  const before = { offline: 3, note: 'old' };
  const result = await saveOfflineScreen(api, 'billy', before, { kind: 'set', picture: new Blob(['x']) }, 'new', why);
  assert.deepEqual(result, { screen: before, error: null, pictureError: 'that picture was flagged' });
  assert.deepEqual(calls, ['picture billy 1']);
});

test('a refused note keeps the picture that did save', async () => {
  const { api } = fakeApi({ saveOfflineNote: 'too long' });
  const result = await saveOfflineScreen(api, 'billy', { offline: null, note: 'old' }, { kind: 'set', picture: new Blob(['x']) }, 'new', why);
  assert.deepEqual(result, { screen: { offline: 7, note: 'old' }, error: 'not saved: too long' });
});

test('the note keeps the old 140 limit', () => {
  assert.equal(MAX_OFFLINE_NOTE_CHARS, 140);
  assert.match(edit, /maxLength=\{MAX_OFFLINE_NOTE_CHARS\}/);
});

test('a successful save updates the player in place with no saved label', () => {
  assert.match(edit, /store\.set\(offlineAtom, result\.screen\.offline\);\s*store\.set\(offlineNoteAtom, result\.screen\.note\);/);
  assert.doesNotMatch(edit, /offline-edit-saved/);
  assert.doesNotMatch(edit, /SAVED_HOLD_MS/);
});

const urls = { offlineUrl: (name: string, v: number) => `offline/${name}/${v}`, streamThumbUrl: (name: string, id: number) => `thumb/${name}/${id}` };

test('the offline picture goes custom picture, then last stream thumbnail, then the generated face', () => {
  assert.equal(offlinePictureUrl(urls, 'billy', 3, 9), 'offline/billy/3');
  assert.equal(offlinePictureUrl(urls, 'billy', null, 9), 'thumb/billy/9');
  assert.equal(offlinePictureUrl(urls, 'billy', null, undefined), null);
  assert.equal(offlinePictureUrl(urls, 'billy', 3, undefined), 'offline/billy/3');
});

test('the popover preview shows what the player shows, and what it falls back to once a remove is saved', () => {
  for (const [offline, thumb] of [
    [3, 9],
    [null, 9],
    [null, undefined],
    [3, undefined]
  ] as const) {
    assert.equal(previewPictureUrl(urls, 'billy', offline, thumb, { kind: 'keep' }, null), offlinePictureUrl(urls, 'billy', offline, thumb));
  }
  assert.equal(previewPictureUrl(urls, 'billy', 3, 9, { kind: 'remove' }, null), 'thumb/billy/9');
  assert.equal(previewPictureUrl(urls, 'billy', 3, undefined, { kind: 'remove' }, null), null);
  assert.equal(previewPictureUrl(urls, 'billy', 3, 9, { kind: 'set', picture: new Blob(['x']) }, 'blob:staged'), 'blob:staged');
});

test('the player and the popover both take their picture from the one helper', () => {
  assert.match(watch, /const offlineThumb = offlinePictureUrl\(api, name, offline, thumbs\?\.\[0\]\);/);
  assert.match(watch, /<OfflineEdit name=\{name\} avatar=\{avatar\} offline=\{offline\} thumb=\{thumbs\?\.\[0\]\}/);
  assert.match(edit, /const previewUrl = previewPictureUrl\(api, name, offline, thumb, change, preview\);/);
  assert.doesNotMatch(edit, /api\.offlineUrl|api\.streamThumbUrl/);
  assert.match(edit, /<BlurredPicture name=\{name\} version=\{avatar\} strong \/>/);
});

test('upload sits on the left edge of the preview and remove on the right', () => {
  assert.match(edit, /<div className="flex justify-between gap-1\.5">\s*<Button id="offline-edit-upload"/);
});
