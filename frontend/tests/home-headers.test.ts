import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { SECTION_DOT, SECTION_TITLE } from '../src/shared-components/section.ts';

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

test('the home live and groups heading pills are the links, with a trailing arrow and a tooltip', () => {
  assert.doesNotMatch(home, /MoreLink|aside=/);
  assert.match(home, /to="\/active"\s+label="all active streams"\s+linkId="home-live-more"/);
  assert.match(home, /to="\/groups"\s+label="all groups"\s+linkId="home-groups-more"/);
  const part = block(home, 'function Part(', '\n}\n');
  assert.match(part, /<Tooltip content=\{label\}>\s*<Link id=\{linkId\} to=\{to\} className=\{cn\(SECTION_TITLE, line, TITLE_LINK\)\}>/);
  assert.match(part, /<RiArrowRightSLine aria-hidden size=\{16\} className=\{TITLE_ARROW\} \/>/);
  assert.doesNotMatch(part, /\stitle=/);
  const link = block(home, 'const TITLE_LINK', ';\n');
  assert.match(link, /active:scale-\[0\.97\]/);
  assert.match(link, /bubble:hover:bg-secondaryStroke/);
  assert.match(link, /hover:border-textPrimary/);
  assert.doesNotMatch(link, /shadow|ring-|translate/);
  const arrow = block(home, 'const TITLE_ARROW', ';\n');
  assert.match(arrow, /group-hover\/title:translate-x-0\.5/);
  assert.match(arrow, /group-focus-visible\/title:translate-x-0\.5/);
  assert.match(arrow, /motion-reduce:group-hover\/title:translate-x-0/);
  assert.match(part, /flex h-16 w-fit items-center max-md:static/);
  assert.doesNotMatch(block(home, 'function Followed', '\nfunction '), /linkId|to="/);
});

test('only the heading pills link out to /active and /groups', () => {
  assert.doesNotMatch(home, /id="active-home"|id="groups-home"/);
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
  assert.equal(SECTION_DOT.live, 'bg-increase');
  assert.equal(SECTION_DOT.offline, 'bg-textTertiary');
  assert.match(SECTION_TITLE, /border-b-4/);
  assert.match(SECTION_TITLE, /bubble:rounded-control/);
});

test('active streams and groups opt into the section header', () => {
  assert.match(block(home, 'export function ActivePage', '\n}\n'), /section="live"/);
  assert.match(explore, /section="offline"/);
  for (const page of ['app/watch/WatchPage.tsx', 'app/live/LivePage.tsx', 'app/admin/AdminPage.tsx', 'app/people/PeoplePage.tsx']) assert.doesNotMatch(read(page), /<PageFrame\b[^>]*\ssection=/, page);
});

test('the section header is a segmented pill: a back to home segment, a divider and the static page label, actions at the right', () => {
  const variant = block(frame, '  if (section) {', '\n  }\n');
  assert.doesNotMatch(variant, /HomeLink|BUBBLE_HEADER|border-b |border-l-4|text-\[1\.75rem\]|shadow|ring-|z-\[/);
  assert.match(variant, /sticky top-\[var\(--banner-h,0px\)\] z-30 mb-2 flex h-16 items-center gap-4 bg-background py-3/);
  assert.match(variant, /<SectionCrumb section=\{section\} titleId=\{titleId\} title=\{title\} \/>/);
  assert.match(variant, /<div className="ml-auto flex shrink-0 items-center gap-2">\s*\{aside\}\s*<TopActions \/>/);
  const crumb = block(frame, 'function SectionCrumb(', '\n}\n');
  assert.match(crumb, /<nav aria-label="breadcrumb" className=\{cn\(CRUMB, className\)\}>/);
  assert.match(crumb, /<Tooltip content="back to home">\s*<Link id="home" to="\/" aria-label="back to home" className=\{CRUMB_HOME\}>/);
  assert.match(crumb, /<RiArrowLeftLine aria-hidden size=\{20\}/);
  assert.match(block(frame, 'const CRUMB_HOME =', 'const CRUMB_DIVIDER'), /gap-1\.5 rounded-l-control pl-3 pr-3\.5 text-xl font-semibold leading-tight text-textSecondary/);
  assert.match(crumb, /<h1 id=\{titleId\} aria-current="page" className="[^"]*text-xl font-semibold leading-tight"/);
  assert.match(crumb, /<span className="max-md:hidden">home<\/span>/);
  assert.match(crumb, /<span aria-hidden className=\{CRUMB_DIVIDER\} \/>\s*<h1 id=\{titleId\} aria-current="page"/);
  assert.match(crumb, /SECTION_DOT\[section\]/);
  assert.doesNotMatch(crumb, /shadow|ring-|title=|SECTION_TITLE|SECTION_LINE|font-normal text-textTertiary">\s*\//);
  const crumbCss = block(frame, 'const CRUMB =', 'function SectionCrumb(');
  assert.match(crumbCss, /h-\[37px\][^']*rounded-control border border-primaryStroke[^']*bubble:border-transparent bubble:bg-backgroundTertiary/);
  assert.match(crumbCss, /rounded-l-control[^"]*hover:bg-backgroundTertiary[^"]*active:scale-\[0\.97\][^"]*focus-visible:outline-primaryBlue[^"]*bubble:hover:bg-secondaryStroke/);
  assert.match(crumbCss, /max-md:w-\[35px\][^"]*max-md:after:-inset-\[5px\]/);
  assert.match(crumbCss, /const CRUMB_DIVIDER = 'my-2 w-px[^']*bg-primaryStroke[^']*group-has-\[#home:hover\]\/crumb:opacity-0/);
  assert.doesNotMatch(crumbCss, /shadow|ring-|cursor-pointer|scale-(?!\[0\.97\]|100)/);
  const mobile = block(frame, '  if (mobile) {', '\n  if (person) {');
  assert.match(mobile, /\{title && !section && !homeByGoLive && !homeByEnd && <MobileHomeLink \/>\}/);
  assert.match(mobile, /<SectionCrumb section=\{section\} titleId=\{titleId\} title=\{title\} className="ml-1" \/>/);
  assert.match(mobile, /home=\{homeByGoLive && !section\}/);
  assert.match(mobile, /<\/div>\s*\{titleEnd && <div className="mb-3">\{titleEnd\}<\/div>\}\s*\{children\}/);
  assert.match(variant, /<SectionCrumb section=\{section\} titleId=\{titleId\} title=\{title\} \/>\}\s*\{titleEnd\}\s*<div className="ml-auto/);
});
