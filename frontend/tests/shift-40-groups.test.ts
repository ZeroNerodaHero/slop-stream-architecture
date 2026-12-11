import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const src = (f: string) => readFileSync(join(import.meta.dirname, '../src', f), 'utf8');

test('group errors open a notice instead of an inline line', () => {
  assert.match(src('app/explore/ServerRoom.tsx'), /<TextNotice id="group-action-error" text=\{actionError\}/);
  assert.match(src('app/explore/ServerRoom.tsx'), /<TextNotice id=\{`\$\{id\}-status`\} text=\{status\}/);
  assert.match(src('app/explore/ExplorePage.tsx'), /<TextNotice id="groups-join-error" text=\{joinError\}/);
  assert.match(src('app/join/JoinPage.tsx'), /<TextNotice id="join-error-dialog" text=\{joinError\}/);
  assert.match(src('app/explore/EmotesSection.tsx'), /<TextNotice id="emote-error-dialog"/);
  assert.match(src('shared-components/GroupMod.tsx'), /<TextNotice id="member-info-roles-error" text=\{roleError\}/);
});

test('the text channel cap is a disabled add with a tooltip', () => {
  const s = src('app/explore/ServerRoom.tsx');
  assert.doesNotMatch(s, /text channels is the cap/);
  assert.equal(s.match(/\$\{CHANNEL_CAP\} text channels max\. delete one first\./g)?.length, 2);
});

test('a channel name fault is a red border and an icon, not a line', () => {
  const s = src('app/explore/ServerRoom.tsx');
  assert.doesNotMatch(s, /<p id="channel-name-fault"/);
  assert.match(s, /<span id="channel-name-fault" className="sr-only">/);
});

test('the voice join card adds no lines after it renders', () => {
  const s = src('app/explore/VoiceRoom.tsx');
  assert.doesNotMatch(s, /voice-room-error/);
  assert.doesNotMatch(s, /joining moves you here/);
  assert.match(s, /<div className="relative shrink-0">\s*<p\s+id="voice-room-video-error"[^>]*className="pointer-events-none absolute/);
});
