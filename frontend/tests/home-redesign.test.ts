import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { byViewers, featuredGroup, freshCount, justStarted, liveInGroups, liveOf, mosaic, sortGroups, splitHero, tileSize, uptime, UP_NEXT } from '../src/app/home/arrange.ts';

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

test('the hero is the most watched stream, the next few go up next and the rest to the carousel', () => {
  const list = [stream('a', 5, 10), stream('b', 90, 20), stream('c', null, 30), stream('d', 40, 40), stream('e', 40, 50), stream('f', 1, 60), stream('g', 2, 70)];
  const ranked = byViewers(list, views(list));
  assert.deepEqual(
    ranked.map((s) => s.name),
    ['b', 'd', 'e', 'a', 'g', 'f', 'c']
  );
  const { hero, next, rest } = splitHero(ranked);
  assert.equal(hero?.name, 'b');
  assert.equal(next.length, UP_NEXT);
  assert.deepEqual(
    next.map((s) => s.name),
    ['d', 'e', 'a', 'g']
  );
  assert.deepEqual(
    rest.map((s) => s.name),
    ['f', 'c']
  );
  const phone = splitHero(ranked, 0);
  assert.equal(phone.next.length, 0);
  assert.equal(phone.rest.length, list.length - 1);
  assert.deepEqual(splitHero([]), { hero: null, next: [], rest: [] });
});

test('the home hero has the live badge, viewers, uptime, a gradient caption and boxed watch and follow', () => {
  const hero = block(cards, 'export function Hero(', '\n}\n');
  assert.match(hero, /<LiveBadge/);
  assert.match(hero, /<ViewersPill name=\{stream\.name\} id=\{`viewers-\$\{stream\.name\}`\}/);
  assert.match(hero, /<StreamPicture stream=\{stream\} eager playing \/>/);
  assert.match(hero, /aria-label=\{`watch \$\{stream\.name\}`\}/);
  assert.match(hero, /<HeroCaption stream=\{stream\} idPrefix="hero-" follow \/>/);
  const caption = block(cards, 'export function HeroCaption(', '\n}\n');
  assert.match(caption, /bg-gradient-to-t from-black\/90/);
  assert.match(caption, /up <Uptime since=\{stream\.since\} \/>/);
  assert.match(caption, /<FollowButton id=\{`\$\{idPrefix\}follow-/);
  assert.match(caption, /buttonClassName\('primary', 'h-10 px-5 py-0 text-sm'\)\}>\s*watch\s*<\/Link>/);
  assert.match(block(home, 'function HomeLive(', '\n}\n'), /<Hero stream=\{hero\} \/>[\s\S]*id="up-next"[\s\S]*<Carousel id="everyone-live"/);
  assert.match(block(home, 'function HomeLive(', '\n}\n'), /splitHero\(ranked \?\? \[\], mobile \? 0 : UP_NEXT\)/);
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
  assert.match(tile, /id=\{`rank-\$\{stream\.name\}`\}/);
  assert.match(tile, /id=\{`share-\$\{stream\.name\}`\}[\s\S]*bg-increase[\s\S]*width: `\$\{\(share \* 100\)\.toFixed\(1\)\}%`/);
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
  assert.match(block(home, 'function Mosaic(', '\n}\n'), /<Carousel\s+id="just-started"/);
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
    sortGroups(sorted, 'all').map((s) => s.name),
    ['a', 'b', 'c']
  );
  assert.deepEqual(
    sortGroups(sorted, 'live').map((s) => s.name),
    ['c', 'a']
  );
  assert.deepEqual(
    sortGroups(sorted, 'members').map((s) => s.name),
    ['b', 'c', 'a']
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
  assert.match(explore, /<Section id="public" title="discover"/);
  assert.match(explore, /<section id="people"/);
  assert.doesNotMatch(explore, /online|in voice|peak|newest/);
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
