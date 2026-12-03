import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { LIVE_LINE, OFFLINE_LINE, SECTION_LINE, SECTION_TITLE } from '../src/shared-components/section.ts';

const read = (path: string) => readFileSync(join(import.meta.dirname, '../src', path), 'utf8');
const home = read('app/home/HomePage.tsx');
const frame = read('shared-components/PageFrame.tsx');
const explore = read('app/explore/ExplorePage.tsx');

function block(src: string, start: string, end: string): string {
  const from = src.indexOf(start);
  assert.notEqual(from, -1, start);
  const to = src.indexOf(end, from + start.length);
  assert.notEqual(to, -1, end);
  return src.slice(from, to);
}

test('home live and groups headings get a boxed more caret next to the title', () => {
  assert.match(home, /<MoreLink id="home-live-more" to="\/active" label="all active streams" \/>/);
  assert.match(home, /<MoreLink id="home-groups-more" to="\/groups" label="all groups" \/>/);
  const more = block(home, 'function MoreLink', '\n}\n');
  assert.match(more, /<Tooltip content=\{label\}>/);
  assert.match(more, /aria-label=\{label\}/);
  assert.match(more, /buttonClassName\('secondary', 'mb-2 h-10 w-10 p-0 bubble:mb-0'\)/);
  assert.match(more, /<RiArrowRightSLine aria-hidden size=\{22\} \/>/);
  assert.doesNotMatch(more, /title=/);
  assert.match(block(home, 'function Part(', '\n}\n'), /flex h-16 w-fit items-center gap-1\.5 max-md:static/);
  assert.doesNotMatch(block(home, 'function Followed', '\nfunction '), /MoreLink/);
});

test('the live and groups heading text is plain, only the carets link out', () => {
  assert.doesNotMatch(home, /id="active-home"|id="groups-home"/);
  assert.doesNotMatch(home, /hover:text-primaryBlue">\s*(active streams|groups)\s*</);
  assert.equal(home.match(/to="\/active"/g)?.length, 1);
  assert.equal(home.match(/to="\/groups"/g)?.length, 1);
  assert.match(home, /heading=\{\s*<>\s*active streams\s*\{list &&/);
  assert.match(home, /heading=\{\s*<>\s*groups\s*\{query\.data &&/);
});

test('create group is gone from the home groups section', () => {
  const groups = block(home, 'function Groups()', '\nfunction ');
  assert.doesNotMatch(groups, /home-groups-create|create group|setMaking|MakeGroupDialog/);
  assert.doesNotMatch(home, /MakeGroupDialog|mayMakeGroup/);
  assert.match(explore, /id="groups-create"/);
  assert.match(explore, /<MakeGroupDialog/);
});

test('home and the section header share one section title module', () => {
  assert.doesNotMatch(home, /const (SECTION_TITLE|LIVE_LINE|OFFLINE_LINE|SECTION_COUNT) =/);
  assert.match(home, /from '@\/shared-components\/section'/);
  assert.match(frame, /from '@\/shared-components\/section'/);
  assert.equal(SECTION_LINE.live, LIVE_LINE);
  assert.equal(SECTION_LINE.offline, OFFLINE_LINE);
  assert.match(SECTION_TITLE, /border-b-4/);
  assert.match(SECTION_TITLE, /bubble:rounded-control/);
});

test('active streams and groups opt into the section header', () => {
  assert.match(block(home, 'export function ActivePage', '\n}\n'), /section="live"/);
  assert.match(explore, /section="offline"/);
  for (const page of ['app/watch/WatchPage.tsx', 'app/live/LivePage.tsx', 'app/admin/AdminPage.tsx', 'app/people/PeoplePage.tsx']) assert.doesNotMatch(read(page), /<PageFrame\b[^>]*\ssection=/, page);
});

test('the section header has no panel, a square home link, the section title and actions at the right', () => {
  const variant = block(frame, '  if (section) {', '\n  }\n');
  assert.doesNotMatch(variant, /BUBBLE_HEADER|border-b |border-l-4|text-\[1\.75rem\]|shadow|ring-|z-\[/);
  assert.match(variant, /sticky top-\[var\(--banner-h,0px\)\] z-30 mb-2 flex h-16 items-center gap-4 bg-background py-3/);
  assert.match(variant, /<HomeLink square \/>/);
  assert.match(variant, /cn\(SECTION_TITLE, SECTION_LINE\[section\]/);
  assert.match(variant, /<div className="ml-auto flex shrink-0 items-center gap-2">\s*\{aside\}\s*<TopActions \/>/);
  assert.ok(frame.indexOf('  if (section) {') > frame.indexOf('  if (mobile) {'), 'mobile header stays as is');
});
