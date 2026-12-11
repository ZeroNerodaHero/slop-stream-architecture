import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const root = join(import.meta.dirname, '../src');
const src = (file: string) => readFileSync(join(root, file), 'utf8');

test('the watch page has no not-live line over the about tab', () => {
  assert.doesNotMatch(src('app/watch/WatchPage.tsx'), /offlineWords/);
});

test('a follow error opens a notice, not a bar in the rail', () => {
  const friends = src('shared-components/Friends.tsx');
  assert.match(friends, /<TextNotice id="friends-note" text=\{note\}/);
  assert.doesNotMatch(friends, /<p id="friends-note"/);
});
