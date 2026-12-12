import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const root = join(import.meta.dirname, '../src/shared-components');
const src = (file: string) => readFileSync(join(root, file), 'utf8');

const FILES = [
  'user-modal/SecurityTab.tsx',
  'user-modal/ProfileTab.tsx',
  'user-modal/VoiceTab.tsx',
  'user-modal/NotificationsTab.tsx',
  'user-modal/SoundsSection.tsx',
  'user-modal/GroupsTab.tsx',
  'user-modal/StatsTab.tsx',
  'SocialsEditor.tsx',
  'ModTab.tsx',
  'WelcomeEditor.tsx'
];

test('no quiet status is handed a first render hint', () => {
  for (const f of FILES) assert.doesNotMatch(src(f), /<Status[^>]*whyNot[^>]*quiet/, f);
});

test('security confirms open a modal, not a sure? swap', () => {
  const s = src('user-modal/SecurityTab.tsx');
  assert.doesNotMatch(s, /sure\? unlink|sure\? disconnect/);
  assert.match(s, /id="sec-unlink-confirm"/);
  assert.match(s, /id="sec-disconnect-confirm"/);
  assert.match(s, /id="sec-last-device"[\s\S]*?stayOpen/);
});

test('success lines are gone', () => {
  assert.doesNotMatch(src('user-modal/SecurityTab.tsx'), /unlinked`|disconnected: slop/);
  assert.doesNotMatch(src('user-modal/ProfileTab.tsx'), /saved as/);
  assert.doesNotMatch(src('SocialsEditor.tsx'), /save to keep it/);
  assert.doesNotMatch(src('ModTab.tsx'), /is a janny now|ban is lifted|timeout is over|chat is \$\{/);
});
