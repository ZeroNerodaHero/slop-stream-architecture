import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { carriesImages, carriesMedia, imageFiles, installDropGuard, isFileDrag, mediaFiles } from '../src/infra/file-drop.ts';

const src = (file: string) => readFileSync(join(import.meta.dirname, '../src', file), 'utf8');
const file = (name: string, type: string) => new File(['x'], name, { type });
const carrier = (types: string[], items: { kind: string; type: string }[] = []) => ({ types, items });

test('only drags that carry files count', () => {
  assert.equal(isFileDrag(carrier(['Files'])), true);
  assert.equal(isFileDrag(carrier(['text/plain', 'text/uri-list'])), false);
  assert.equal(isFileDrag(carrier([])), false);
  assert.equal(isFileDrag(null), false);
});

test('a drag shows the target when it may hold a picture or video', () => {
  assert.equal(carriesMedia(carrier(['Files'], [{ kind: 'file', type: 'image/png' }])), true);
  assert.equal(carriesMedia(carrier(['Files'], [{ kind: 'file', type: 'video/mp4' }])), true);
  assert.equal(carriesMedia(carrier(['Files'], [{ kind: 'file', type: 'application/pdf' }])), false);
  assert.equal(carriesMedia(carrier(['Files'], [{ kind: 'file', type: '' }])), true);
  assert.equal(carriesMedia(carrier(['Files'])), true);
  assert.equal(carriesMedia(carrier(['text/plain'], [{ kind: 'string', type: 'text/plain' }])), false);
  assert.equal(carriesImages(carrier(['Files'], [{ kind: 'file', type: 'video/mp4' }])), false);
  assert.equal(carriesImages(carrier(['Files'], [{ kind: 'file', type: 'image/gif' }])), true);
});

test('dropped files keep only pictures and videos', () => {
  const png = file('a.png', 'image/png');
  const mov = file('b.mov', '');
  const pdf = file('c.pdf', 'application/pdf');
  assert.deepEqual(mediaFiles([png, mov, pdf]), [png, mov]);
  assert.deepEqual(imageFiles([png, mov, pdf]), [png]);
});

function dragEvent(type: string, types: string[], prevented = false) {
  const e = new Event(type, { cancelable: true }) as Event & { dataTransfer: { types: string[]; dropEffect: string } };
  Object.defineProperty(e, 'dataTransfer', { value: { types, dropEffect: 'copy' } });
  if (prevented) e.preventDefault();
  return e;
}

test('a file dropped where nothing takes it never opens in the tab', () => {
  const target = new EventTarget();
  const stop = installDropGuard(target as unknown as Window);
  const over = dragEvent('dragover', ['Files']);
  target.dispatchEvent(over);
  assert.equal(over.defaultPrevented, true);
  assert.equal(over.dataTransfer.dropEffect, 'none');
  const drop = dragEvent('drop', ['Files']);
  target.dispatchEvent(drop);
  assert.equal(drop.defaultPrevented, true);
  const text = dragEvent('drop', ['text/plain']);
  target.dispatchEvent(text);
  assert.equal(text.defaultPrevented, false);
  const taken = dragEvent('dragover', ['Files'], true);
  target.dispatchEvent(taken);
  assert.equal(taken.dataTransfer.dropEffect, 'copy');
  stop();
  const after = dragEvent('drop', ['Files']);
  target.dispatchEvent(after);
  assert.equal(after.defaultPrevented, false);
});

test('the guard is on for the whole app', () => {
  assert.match(src('main.tsx'), /installDropGuard\(\);/);
});

test('group view, chats, dms and the about editor take dropped files', () => {
  const room = src('app/explore/ServerRoom.tsx');
  assert.match(room, /<DropSinkContext\.Provider value=\{offerDrop\}>/);
  assert.match(room, /id="group-drop-target" shown=\{groupDrop\.over\}/);
  const chat = src('shared-components/ChatPanel.tsx');
  assert.match(chat, /const canUpload = !needsNick && !held && !blocked && !recording;/);
  assert.match(chat, /useOfferDrop\(takeDropped, canUpload\)/);
  assert.match(chat, /onPaste=\{canUpload \?/);
  assert.match(chat, /<DropTarget id="chat-drop" shown=\{drop\.over\} \/>/);
  assert.match(src('shared-components/FriendChat.tsx'), /<DropTarget id="friend-chat-drop" shown=\{drop\.over\}/);
  assert.match(src('shared-components/about/AboutEditor.tsx'), /dropOn=\{dropOn === b\.id\}/);
  assert.match(src('shared-components/about/EditorCell.tsx'), /<DropTarget id=\{`about-drop-\$\{b\.id\}`\} shown=\{dropOn\}/);
});

test('the drop target is a dashed primary border with no shadow, ring or z-index', () => {
  const drop = src('shared-components/FileDrop.tsx');
  assert.match(drop, /border-2 border-dashed border-primaryBlue/);
  assert.match(drop, /pointer-events-none/);
  assert.doesNotMatch(drop, /shadow|ring-|\bz-\[|\bz-\d|zIndex|title=/);
  assert.match(drop, />drop to upload</);
});
