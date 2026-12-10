import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { ago } from '../src/utils/since.ts';

const read = (path: string) => readFileSync(join(import.meta.dirname, '../src', path), 'utf8');
const watch = read('app/watch/WatchPage.tsx');
const pills = read('shared-components/PlayerPills.tsx');
const blurred = read('shared-components/BlurredPicture.tsx');
const face = read('shared-components/Face.tsx');

test('an offline player with no thumbnail always shows the blurred face, uploaded or generated', () => {
  assert.doesNotMatch(watch, /avatar !== null/);
  assert.match(watch, /const backdrop = name \? <BlurredPicture name=\{name\} version=\{avatar\} src=\{streamThumb\} \/> : null;/);
  assert.match(watch, /\) : \(\s*name && <BlurredPicture name=\{name\} version=\{avatar\} strong \/>\s*\)\}/);
  assert.match(face, /return <GeneratedAvatar name=\{name\} className=\{className\} \/>;/);
});

test('the strong blur is cover, 1.2x, 40px blur under a 50% black wash, and the default blur is unchanged', () => {
  assert.match(blurred, /const BLURRED = 'absolute inset-0 h-full w-full scale-125 object-cover blur-xl';/);
  assert.match(blurred, /const BLURRED_STRONG = 'absolute inset-0 h-full w-full scale-\[1\.2\] rounded-none object-cover blur-\[40px\]';/);
  assert.match(blurred, /strong \? 'bg-black\/50' : 'bg-black\/40'/);
});

test('the player adds no centred avatar or name, keeps the offline chip and puts last live bottom right clear of the chat button', () => {
  const frame = watch.slice(watch.indexOf('<div id="profile"'), watch.indexOf('<SceneView'));
  assert.doesNotMatch(frame, /justify-center|text-xl|h-24 w-24/);
  assert.match(frame, /<OfflinePill title=\{offlineNote \|\| undefined\} note=\{offlineNote\}/);
  assert.match(frame, /\{phase === 'waiting' && lastLive && \(\s*<LastLivePill\s+id="last-live" at=\{lastLive\} now=\{now\}/);
  assert.match(frame, /!mobile && !chatTab \? 'right-14' : 'right-2'/);
  assert.match(
    pills,
    /'absolute bottom-2 left-2 flex max-w-\[calc\(100%-5rem\)\] items-center gap-1\.5 rounded-control border border-white\/10 bg-black\/70 px-2 py-0\.5 text-xs font-semibold text-white'/
  );
  assert.match(pills, /'absolute bottom-2 flex items-center rounded-control border border-white\/10 bg-black\/70 px-2 py-0\.5 text-xs font-semibold text-white'/);
  assert.match(pills, /last live \{ago\(at, now\)\}/);
  assert.match(watch, /const lastLive = card\?\.last_live \?\? null;/);
  assert.doesNotMatch(frame, /shadow|ring-|\/\/ |\/\*/);
});

test('last live reads as a lowercase relative time', () => {
  const now = Date.parse('2026-12-06T07:00:00Z');
  assert.equal(`last live ${ago('2026-12-01T05:14:01Z', now)}`, 'last live 5 days ago');
  assert.equal(`last live ${ago('2026-12-06T06:20:00Z', now)}`, 'last live 40 min ago');
});
