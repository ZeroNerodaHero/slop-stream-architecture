import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const src = (file: string) => readFileSync(join(import.meta.dirname, '../src', file), 'utf8');

test('channel player and profile popup share the offline pills', () => {
  for (const file of ['app/watch/WatchPage.tsx', 'shared-components/ProfilePopup.tsx']) {
    const s = src(file);
    assert.match(s, /import \{ LastLivePill, OfflinePill \} from '@\/shared-components\/PlayerPills'/);
    assert.doesNotMatch(s, /last live \{ago/);
  }
});

test('profile popup pills skip chat and need a past stream', () => {
  const s = src('shared-components/ProfilePopup.tsx');
  assert.doesNotMatch(s, /ChatOpenButton/);
  assert.match(s, /\{lastLive && <LastLivePill id="profile-popup-last-live" at=\{lastLive\} now=\{now\} className="right-2" \/>\}/);
  assert.match(s, /<OfflinePicture[^>]*>\s*\{pills\}\s*<\/OfflinePicture>/);
  assert.match(s, /\{backdrop\}\s*\{pills\}/);
});

test('pills keep the player chip look', () => {
  const s = src('shared-components/PlayerPills.tsx');
  assert.match(s, /absolute bottom-2 flex items-center rounded-control border border-white\/10 bg-black\/70 px-2 py-0\.5 text-xs font-semibold text-white/);
  assert.doesNotMatch(s, /\btitle=|shadow|ring-|z-\d|zIndex|^\s*\/\/|\{\/\*/m);
});
