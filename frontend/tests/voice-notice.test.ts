import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const src = (file: string) => readFileSync(join(import.meta.dirname, '../src', file), 'utf8');
const count = (text: string, part: string) => text.split(part).length - 1;

test('the call view draws the group chat notice', () => {
  const room = src('app/explore/VoiceRoom.tsx');
  assert.match(room, /import \{ ChatNotice \} from '@\/shared-components\/ChatNotice';/);
  assert.match(room, /const chat = serverChat\(server\);\s+const notice = useAtomValue\(chat\.noticeAtom\);/);
  assert.match(room, /<ChatNotice id="voice-notice" notice=\{notice\} onDismiss=\{\(\) => chat\.showNotice\(''\)\} \/>/);
  assert.equal(count(room, '<VoiceNotice server={room.name}'), 2);
});

test('the call view anchors its notice in a positioned box above the bar', () => {
  const room = src('app/explore/VoiceRoom.tsx');
  const call = room.slice(room.indexOf('function Call('), room.indexOf('export type TileSize'));
  const notice = call.indexOf('<VoiceNotice');
  assert.ok(notice > 0 && notice < call.indexOf('<ControlBar'));
  assert.match(
    call,
    /<VoiceNotice server=\{room\.name\} className=\{mobile \? 'fixed inset-x-0 bottom-\[calc\(4\.5rem\+env\(safe-area-inset-bottom\)\)\]' : 'relative shrink-0'\} \/>/
  );
  const card = room.slice(room.indexOf('function JoinCard('), room.indexOf('function FaceWithPresence('));
  assert.match(card, /cn\(FRAME, 'relative /);
  assert.match(card, /<VoiceNotice server=\{room\.name\} className="absolute inset-x-0 bottom-0" \/>/);
});

test('the chat and the call share one notice', () => {
  const panel = src('shared-components/ChatPanel.tsx');
  const shared = src('shared-components/ChatNotice.tsx');
  assert.doesNotMatch(panel, /const TOAST/);
  assert.doesNotMatch(panel, /function ChatNotice/);
  assert.equal(count(panel, '<ChatNotice id="chat-notice" notice={notice} onDismiss={() => room.showNotice(\'\')} />'), 3);
  assert.equal(count(panel, '<ChatNotice '), 3);
  assert.match(shared, /export function ChatNotice\(\{ id, notice, onDismiss \}/);
  assert.match(shared, /<span id=\{id\} role="status" aria-live="polite" className=\{cn\(TOAST, !notice && 'sr-only'\)\}>/);
  assert.doesNotMatch(shared, /chat-notice|shadow|ring-|title=/);
  assert.equal(count(shared, ' z-'), 1);
});
