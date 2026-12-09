import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  byViewers,
  favoritesFirst,
  featuredGroup,
  freshCount,
  GROUP_SORTS,
  HOME_WALL,
  justStarted,
  liveInGroups,
  liveOf,
  mosaic,
  oddLast,
  sortGroups,
  tileSize,
  uptime,
  wall,
  wallSize
} from '../src/app/home/arrange.ts';

const read = (path: string) => readFileSync(join(import.meta.dirname, '../src', path), 'utf8');
const home = read('app/home/HomePage.tsx');
const cards = read('app/home/live-cards.tsx');
const carousel = read('shared-components/Carousel.tsx');
const explore = read('app/explore/ExplorePage.tsx');

function block(src: string, start: string, end: string): string {
  const from = src.indexOf(start);
  assert.notEqual(from, -1, start);
  const to = src.indexOf(end, from + start.length);
  assert.notEqual(to, -1, end);
  return src.slice(from, to);
}

const now = Date.parse('2026-12-03T12:00:00Z');
const at = (mins: number) => new Date(now - mins * 60_000).toISOString();
const stream = (name: string, viewers: number | null, mins: number | null) => ({ name, viewers, since: mins === null ? null : at(mins) });
const views = (list: { name: string; viewers: number | null }[]) => (name: string) => list.find((s) => s.name === name)?.viewers ?? null;

test('home is a live wall: the most watched leads, capped near one screen', () => {
  const list = [stream('a', 5, 10), stream('b', 90, 20), stream('c', null, 30), stream('d', 40, 40), stream('e', 40, 50), stream('f', 1, 60), stream('g', 2, 70)];
  const ranked = byViewers(list, views(list));
  assert.deepEqual(
    ranked.map((s) => s.name),
    ['b', 'd', 'e', 'a', 'g', 'f', 'c']
  );
  const tiles = wall(list, views(list));
  assert.equal(HOME_WALL, 6);
  assert.deepEqual(
    tiles.map((t) => [t.stream.name, t.size]),
    [
      ['b', 'lead'],
      ['d', 'large'],
      ['e', 'large'],
      ['a', 'medium'],
      ['g', 'medium'],
      ['f', 'medium']
    ]
  );
  assert.deepEqual(
    wall([], () => 0),
    []
  );
});

const SPAN: Record<string, [number, number]> = { solo: [12, 7], lead: [7, 6], tall: [5, 6], large: [5, 3], stack: [5, 2], wide: [6, 3], medium: [4, 3] };

test('the wall tiles a full rectangle on desktop for any count, and a lone last tile spans the row on phone', () => {
  for (let live = 1; live <= 12; live++) {
    const shown = Math.min(live, HOME_WALL);
    const sizes = Array.from({ length: shown }, (_, i) => wallSize(i + 1, shown));
    const area = sizes.reduce((sum, size) => sum + SPAN[size][0] * SPAN[size][1], 0);
    const rows = shown === 1 ? 7 : shown <= 4 ? 6 : 9;
    assert.equal(area, 12 * rows, `${live} live: ${sizes.join(',')}`);
    const phone = 1 + Math.ceil((shown - 1) / 2);
    const lone = Array.from({ length: shown }, (_, i) => oddLast(i + 1, shown)).filter(Boolean).length;
    assert.equal(lone, shown > 1 && (shown - 1) % 2 === 1 ? 1 : 0, `${live} live`);
    assert.ok(phone <= 4);
  }
  assert.deepEqual(
    [1, 2, 3, 4, 5].map((n) => Array.from({ length: n }, (_, i) => wallSize(i + 1, n)).join(',')),
    ['solo', 'lead,tall', 'lead,large,large', 'lead,stack,stack,stack', 'lead,large,large,wide,wide']
  );
  assert.equal(oddLast(6, 6), true);
  assert.equal(oddLast(5, 5), false);
  assert.equal(oddLast(1, 1), false);
});

test('home renders the mosaic as a wall under the active streams header, with the hero caption on the lead', () => {
  const page = block(home, 'export function HomePage(', '\n}\n');
  assert.match(page, /<Mosaic live=\{live\} wall \/>/);
  assert.doesNotMatch(home, /HomeLive|splitHero|UP_NEXT|HERO_ROW|id="up-next"|id="everyone-live"|<Hero /);
  assert.doesNotMatch(cards, /export function Hero\(/);
  const mosaicFn = block(home, 'function Mosaic(', '\n}\n');
  assert.match(mosaicFn, /wallTiles\(ranked \?\? \[\], inOrder, HOME_WALL\)/);
  assert.doesNotMatch(mosaicFn, /homeViewersAtom/);
  assert.doesNotMatch(mosaicFn, /ActiveStats/);
  assert.match(block(home, 'export function ActivePage(', '\n}\n'), /titleEnd=\{list && list\.length > 0 \? <ActiveStats list=\{list\} \/> : undefined\}/);
  assert.match(home, /<p id="active-stats" className="flex min-w-0 items-baseline gap-3 whitespace-nowrap text-sm text-textSecondary">/);
  assert.match(mosaicFn, /cn\(MOSAIC, wall && WALL_GAP\)/);
  assert.match(home, /const WALL_GAP = 'gap-3';/);
  assert.match(home, /const ODD_LAST = 'max-md:col-span-6 max-md:row-span-3';/);
  const tile = block(home, 'function MosaicTile(', '\n}\n');
  assert.match(tile, /wall \? \(\s*<HeroCaption stream=\{stream\} idPrefix="hero-" follow \/>/);
  assert.match(tile, /\{!wall && <ShareBar name=\{stream\.name\} \/>\}/);
  assert.match(tile, /wall && oddLast\(rank, total\) && ODD_LAST/);
  assert.match(tile, /wall \? 'line-clamp-2 \[overflow-wrap:anywhere\] max-md:text-sm' : 'truncate'/);
  const caption = block(cards, 'export function HeroCaption(', '\n}\n');
  assert.match(caption, /bg-gradient-to-t from-black\/90/);
  assert.match(caption, /up <Uptime since=\{stream\.since\} \/>/);
  assert.match(caption, /<FollowButton id=\{`\$\{idPrefix\}follow-/);
  assert.match(caption, /buttonClassName\('primary', 'h-10 px-5 py-0 text-sm'\)\}>\s*watch\s*<\/Link>/);
  assert.match(caption, /compact \? 'truncate' : 'line-clamp-2 \[overflow-wrap:anywhere\]'/);
});

test('uptime reads like the mock', () => {
  assert.equal(uptime(null, now), '');
  assert.equal(uptime(at(0), now), 'now');
  assert.equal(uptime(at(52), now), '52m');
  assert.equal(uptime(at(65), now), '1h 05m');
  assert.equal(uptime(at(192), now), '3h 12m');
  assert.equal(uptime(at(60 * 26), now), '1d 2h');
});

test('the carousel scrolls by boxed back and more buttons with tooltips, snaps, and respects reduced motion', () => {
  assert.match(carousel, /snap-x snap-mandatory/);
  assert.match(carousel, /\[&>li\]:snap-start/);
  assert.match(carousel, /prefers-reduced-motion: reduce/);
  assert.match(carousel, /behavior: still\(\) \? 'auto' : 'smooth'/);
  assert.match(carousel, /<Tooltip content="back">/);
  assert.match(carousel, /<Tooltip content="more">/);
  assert.match(carousel, /aria-label="back"/);
  assert.match(carousel, /aria-label="more"/);
  assert.equal(carousel.match(/buttonClassName\('secondary', 'h-8 w-8 p-0'\)/g)?.length, 2);
  assert.doesNotMatch(carousel, /setInterval|autoplay|title=/);
  assert.match(home, /<Carousel id="home-groups-row" label="groups" trackClassName=\{GROUP_ROW\}>\s*\{groups\.map\(\(group\) => \(\s*<GroupSquare/);
});

test('mosaic tiles follow viewer rank and the bar is each share of all viewers', () => {
  const list = [stream('a', 10, 5), stream('b', 60, 5), stream('c', 30, 5), stream('d', 0, 5), stream('e', null, 5), stream('f', 0, 5), stream('g', 0, 5)];
  const tiles = mosaic(list, views(list));
  assert.deepEqual(
    tiles.map((t) => [t.stream.name, t.rank, t.size]),
    [
      ['b', 1, 'lead'],
      ['c', 2, 'large'],
      ['a', 3, 'large'],
      ['d', 4, 'medium'],
      ['e', 5, 'medium'],
      ['f', 6, 'medium'],
      ['g', 7, 'small']
    ]
  );
  assert.equal(tiles[0].share, 0.6);
  assert.equal(tiles[1].share, 0.3);
  assert.equal(tiles[4].share, 0);
  assert.ok(Math.abs(tiles.reduce((sum, t) => sum + t.share, 0) - 1) < 1e-9);
  assert.deepEqual(
    mosaic([stream('x', 0, 1), stream('y', 0, 1)], () => 0).map((t) => t.share),
    [0, 0]
  );
  assert.equal(tileSize(1, 1), 'solo');
  assert.equal(tileSize(2, 2), 'tall');
  const tile = block(home, 'function MosaicTile(', '\n}\n');
  assert.doesNotMatch(tile, /rank-|data-rank|\{rank\}/);
  assert.match(tile, /<ShareBar name=\{stream\.name\} \/>/);
  const bar = block(home, 'function ShareBar(', '\n}\n');
  assert.match(bar, /useAtomValue\(shareOfAtom\(name\)\)/);
  assert.match(bar, /id=\{`share-\$\{name\}`\}[\s\S]*bg-increase[\s\S]*width: `\$\{\(share \* 100\)\.toFixed\(1\)\}%`/);
  assert.match(tile, /<HeroCaption stream=\{stream\} idPrefix="tile-" compact \/>/);
});

test('just started is newest first and skips streams with no start time', () => {
  const list = [stream('old', 0, 300), stream('new', 0, 2), stream('mid', 0, 40), stream('none', 0, null)];
  assert.deepEqual(
    justStarted(list).map((s) => s.name),
    ['new', 'mid', 'old']
  );
  assert.equal(justStarted(list, 1)[0].name, 'new');
  assert.equal(freshCount(list, now), 1);
  assert.match(block(home, 'function Mosaic(', '\n}\n'), /\{fresh\.length > 0 && \(\s*<JustStartedRail>/);
  const rail = block(home, 'function JustStartedRail(', '\n}\n');
  assert.match(rail, /<Carousel\s+id="just-started"/);
  assert.match(rail, /className="fixed inset-x-0 bottom-0 [^"]*border-t border-primaryStroke bg-background/);
  assert.match(rail, /id="just-started-space" style=\{\{ height: box\?\.height \?\? 0 \}\}/);
});

test('the featured group has the most live members, then the most members', () => {
  const g = (name: string, members: number, live: string[] = []) => ({ name, members, live });
  assert.equal(featuredGroup([g('a', 10, ['x']), g('b', 5, ['y', 'z']), g('c', 900)])?.name, 'b');
  assert.equal(featuredGroup([g('a', 10, ['x']), g('b', 50, ['y'])])?.name, 'b');
  assert.equal(featuredGroup([g('a', 10), g('b', 50), g('c', 20)])?.name, 'b');
  assert.equal(featuredGroup([]), null);
  const live = [{ name: 'y' }, { name: 'x' }, { name: 'q' }];
  assert.deepEqual(
    liveInGroups([g('a', 1, ['x']), g('b', 1, ['y', 'x'])], live).map(({ stream, group }) => `${stream.name}@${group.name}`),
    ['y@b', 'x@a']
  );
  assert.deepEqual(
    liveOf(g('b', 1, ['x', 'q']), live).map((s) => s.name),
    ['x', 'q']
  );
  const sorted = [g('a', 10, ['x']), g('b', 50), g('c', 20, ['y', 'z'])];
  assert.deepEqual(
    sortGroups(sorted, 'members').map((s) => s.name),
    ['b', 'c', 'a']
  );
  const j = (name: string, members: number, joined_at: number | null, created_at: number, favorite = false) => ({ name, members, joined_at, created_at, favorite });
  const joined = [j('a', 5, 300, 10), j('b', 9, 100, 20), j('c', 1, null, 200), j('d', 2, 50, 5, true)];
  assert.deepEqual(
    sortGroups(joined, 'recent').map((s) => s.name),
    ['d', 'a', 'c', 'b']
  );
  assert.deepEqual(
    sortGroups(joined, 'oldest').map((s) => s.name),
    ['d', 'b', 'c', 'a']
  );
  assert.deepEqual(
    sortGroups(joined, 'members').map((s) => s.name),
    ['d', 'b', 'a', 'c']
  );
  assert.deepEqual(
    favoritesFirst(joined).map((s) => s.name),
    ['d', 'a', 'b', 'c']
  );
  assert.deepEqual(
    GROUP_SORTS.map((s) => s.label),
    ['most members', 'recently joined', 'oldest joined']
  );
});

test('groups page: featured banner, search with sort buttons, create tile first, live now in groups, discover, people kept', () => {
  assert.match(explore, /const featured = featuredGroup\(shownGroups\)/);
  assert.match(explore, /<FeaturedGroup group=\{featured\} streams=\{liveOf\(featured, live\)\} \/>/);
  assert.match(explore, /GROUP_SORTS\.map/);
  assert.match(explore, /aria-pressed=\{sort === option\.id\}/);
  const yours = block(explore, '<section id="yours"', '</section>');
  assert.ok(yours.indexOf('<MakeTile') < yours.indexOf('<GroupSquare'), 'create tile first');
  assert.match(block(explore, 'function MakeTile(', '\n}\n'), /signedIn \? 'create group' : 'log in to create'/);
  assert.match(explore, /id="groups-create"/);
  assert.match(explore, /<MakeGroupDialog/);
  assert.match(explore, /<Carousel\s+id="live-groups-row"/);
  assert.match(explore, /corner=\{<GroupChip group=\{group\} \/>\}/);
  assert.match(explore, /<Section\s+id="public"\s+title="discover"/);
  assert.match(explore, /<section id="people"/);
  assert.doesNotMatch(explore, /online|in voice|peak|newest/);
});

test('featured banner: amber chip, the whole card opens the group, join stays the only button', () => {
  const banner = block(explore, 'function FeaturedGroup(', '\n}\n');
  assert.match(banner, /id="featured-chip"[^>]*bg-amber-400[^>]*text-neutral-900/);
  assert.match(banner, /<RiStarFill aria-hidden size=\{14\}/);
  assert.match(banner, /featured group/);
  assert.match(
    banner,
    /<Link id="featured-open" to=\{`\/groups\/\$\{group\.name\}`\} aria-label=\{`open \$\{words\.title\}`\} className="absolute inset-0 outline-none" \/>/
  );
  assert.match(banner, /join\s*<\/Button>\s*\)\}\s*<span\s+aria-hidden\s+className="box-border flex h-9 w-9 items-center justify-center rounded-control border border-white\/30 bg-black\/80 text-white[^"]*"\s*>\s*<RiArrowRightLine size=\{18\} \/>\s*<\/span>\s*<\/div>/);
  assert.doesNotMatch(banner, />\s*open\s*</);
  assert.doesNotMatch(banner, /buttonClassName|active:scale|scale-\[/);
  assert.match(banner, /bg-clip-padding/);
  assert.match(banner, /has-\[>a:focus-visible\]:outline-2/);
  assert.match(banner, /has-\[>a:focus-visible\]:outline has-/);
  assert.doesNotMatch(banner, /className=\{cn\('[^']*has-\[>a:focus-visible\]:outline /);
  assert.match(banner, /group-has-\[>a:hover\]\/featured:decoration-current/);
  assert.match(banner, /<div className="pointer-events-none absolute bottom-4 right-4 z-10 flex items-center gap-2 max-md:bottom-3 max-md:right-3">/);
  assert.match(banner, /className="pointer-events-auto relative z-10 box-border h-9 min-h-0 border px-5 py-0 leading-none max-md:min-h-0"/);
  assert.match(banner, /group-has-\[>a:focus-visible\]\/featured:opacity-100 max-md:opacity-100 \[@media\(hover:none\)\]:opacity-100"/);
  assert.match(banner, /className="pointer-events-auto relative z-10 aspect-video/);
  assert.doesNotMatch(banner, /title=|shadow|ring-/);
});

test('featured banner: channel chips sit in the pill row, the right column is only for live streams', () => {
  const banner = block(explore, 'function FeaturedGroup(', '\n}\n');
  assert.match(explore, /const FEATURED_CHANNELS = 3;/);
  assert.match(explore, /const FEATURED_CHANNELS_PHONE = 2;/);
  assert.doesNotMatch(banner, /channels' : 'channel'|'channel' : 'channels'|aspect-video flex-col/);
  assert.match(banner, /<span id="featured-channels" className="contents">/);
  assert.match(banner, /!group\.mine && 'max-md:pr-\[84px\]', shown\.length === 0 && 'md:pr-36'/);
  assert.match(banner, /<span className="max-w-\[160px\] truncate">\{channel\.name\}<\/span>/);
  assert.match(banner, /\+\{more\} more<\/span>/);
  assert.match(banner, /\+\{morePhone\}<\/span>/);
  assert.match(banner, /i >= FEATURED_CHANNELS_PHONE && 'max-md:hidden'/);
  assert.match(banner, /\{shown\.length > 0 && \(\s*<div className="pointer-events-none relative grid grid-cols-2/);
  assert.match(banner, /\$\{shown\.length > 0 \? 'md:grid-cols-\[minmax\(0,1fr\)_minmax\(0,520px\)\]' : ''\}/);
});

test('the redesign keeps the repo rules', () => {
  for (const [name, src] of [
    ['home', home],
    ['cards', cards],
    ['carousel', carousel],
    ['explore', explore]
  ]) {
    assert.doesNotMatch(src, /shadow|ring-|<select|z-\[|\/\/ |\/\*/, name);
    assert.doesNotMatch(src, /rounded-(sm|md|lg|xl|2xl|full)\b|rounded-\[/, name);
  }
});
