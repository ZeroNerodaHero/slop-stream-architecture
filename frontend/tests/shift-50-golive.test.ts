import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const root = join(import.meta.dirname, '../src/shared-components');
const src = (file: string) => readFileSync(join(root, file), 'utf8');
const live = (readdirSync(join(root, 'live'), { recursive: true }) as string[]).filter((f) => f.endsWith('.tsx')).map((f) => `live/${f}`);

test('go live notices open a modal instead of a line', () => {
  const sources = src('live/modules/Sources.tsx');
  assert.match(sources, /<p id="source-status" className="sr-only"/);
  assert.match(sources, /<TextNotice id="source-status-dialog"/);
  assert.match(src('live/modules/Thumbnail.tsx'), /<TextNotice id="thumbstatus-dialog"/);
  assert.match(src('live/modules/Presets.tsx'), /<TextNotice id="live-preset-notice"/);
  assert.match(src('live/modules/Destinations.tsx'), /<TextNotice id="destination-status-dialog"/);
  assert.match(src('live/SourceSettings.tsx'), /listGone && <TextNotice id="sound-status-dialog"/);
  for (const f of live) assert.doesNotMatch(src(f), /empty:-mt-2/, f);
});

test('destinations say nothing on success', () => {
  const dest = src('live/modules/Destinations.tsx');
  for (const words of ['it gets the stream', 'it sits this one out', 'custom rtmp added', 'onStatus(on ? CHAT_WORDS']) assert.ok(!dest.includes(words), words);
  assert.match(dest, /line-clamp-2 h-8/);
});

test('caps are a disabled button with a tooltip', () => {
  assert.match(src('live/modules/Thumbnail.tsx'), /<Tooltip content=\{full \? `\$\{MOST\} pictures at most` : null\}>/);
});

test('the rig words never add a line', () => {
  const model = src('live/ModelControls.tsx');
  assert.match(model, /id="model-rig"[^>]*className="sr-only"/);
  assert.match(src('live/ChatOverlaySettings.tsx'), /<p id="chat-privacy" className="min-h-8/);
});

test('block upload failures open a modal', () => {
  const tools = src('about/BlockTools.tsx');
  assert.match(tools, /<TextNotice id=\{id\('upload-failed'\)\}/);
});
