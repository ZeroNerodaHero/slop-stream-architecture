import assert from 'node:assert/strict';
import { test } from 'node:test';

import fs from 'node:fs';
import path from 'node:path';

import {
  COLS,
  H_MAX,
  ITEMS_MAX,
  ROWS_MAX,
  SPARE,
  biggest,
  blankBlock,
  editRows,
  fits,
  flowed,
  freeRun,
  freeSpot,
  gridded,
  overlaps,
  readingOrder,
  usedRows,
  blockWord,
  cleanHex,
  hexToHsv,
  hsvToHex,
  inkOn,
  cleanLink,
  compactCount,
  httpUrl,
  isBlank,
  joinedWord,
  kindWord,
  markdownToHtml,
  moved,
  newId,
  weekdaysOf,
  wireBlock
} from '../src/infra/about-blocks.ts';

test('markdown becomes the same tags the server allows', () => {
  assert.equal(
    markdownToHtml("### hi i'm wolf\nvtuber rigger, late night\n**just chatting**"),
    "<h3>hi i'm wolf</h3><p>vtuber rigger, late night<br><strong>just chatting</strong></p>"
  );
  assert.equal(markdownToHtml('# big'), '<h2>big</h2>');
  assert.equal(markdownToHtml('1. be nice\n2. no spoilers'), '<ol><li>be nice</li><li>no spoilers</li></ol>');
  assert.equal(markdownToHtml('- **cam** iphone\n- mic'), '<ul><li><strong>cam</strong> iphone</li><li>mic</li></ul>');
  assert.equal(markdownToHtml('> quoted\n> more'), '<blockquote>quoted<br>more</blockquote>');
  assert.equal(markdownToHtml('one\n\ntwo'), '<p>one</p><p>two</p>');
  assert.equal(markdownToHtml('*i* _e_ __u__ ~~s~~'), '<p><em>i</em> <em>e</em> <u>u</u> <s>s</s></p>');
  assert.equal(markdownToHtml('snake_case_word and 2 * 3 * 4'), '<p>snake_case_word and 2 * 3 * 4</p>');
  assert.equal(markdownToHtml('  \n '), '');
});

test('markdown links are http or plain words', () => {
  assert.equal(markdownToHtml('[kit](https://kit.co/wolf)'), '<p><a href="https://kit.co/wolf">kit</a></p>');
  assert.equal(markdownToHtml('[bad](javascript:alert(1))'), '<p>bad)</p>');
  assert.equal(markdownToHtml('see https://wolfhours.art.'), '<p>see <a href="https://wolfhours.art/">https://wolfhours.art</a>.</p>');
  assert.equal(
    markdownToHtml('[a [b](https://x.example)](https://y.example)'),
    '<p><a href="https://x.example/">a [b</a>](<a href="https://y.example/">https://y.example</a>)</p>'
  );
});

test('markdown cannot smuggle html', () => {
  assert.equal(markdownToHtml('<script>alert(1)</script>'), '<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>');
  assert.equal(markdownToHtml('<img src=x onerror=alert(1)>'), '<p>&lt;img src=x onerror=alert(1)&gt;</p>');
  assert.equal(markdownToHtml('[x](https://a.example/"onclick="y)'), '<p><a href="https://a.example/%22onclick=%22y">x</a></p>');
  assert.equal(markdownToHtml('\\*not em\\*'), '<p>*not em*</p>');
});

test('links are http or https only', () => {
  assert.equal(httpUrl('https://kit.co/wolf'), 'https://kit.co/wolf');
  assert.equal(httpUrl('javascript:alert(1)'), null);
  assert.equal(httpUrl('https://user:pw@x.example'), null);
  assert.equal(httpUrl('ftp://x.example'), null);
  assert.equal(cleanLink(''), '');
  assert.equal(cleanLink('kit.co/wolf'), 'https://kit.co/wolf');
  assert.equal(cleanLink('data:text/html,hi'), null);
});

test('wire blocks drop html and bad links', () => {
  const b = blankBlock('panel', {
    html: '<p>x</p>',
    href: 'javascript:alert(1)',
    link: 'discord.gg/wolf',
    items: Array.from({ length: 20 }, () => ({ file: 0, label: 'x', href: 'nope nope' }))
  });
  const w = wireBlock(b);
  assert.equal('html' in w, false);
  assert.equal(w.href, '');
  assert.equal(w.link, 'https://discord.gg/wolf');
  assert.equal(w.items.length, ITEMS_MAX);
  assert.equal(w.items[0]?.href, '');
});

test('ids fit the server rule', () => {
  for (let i = 0; i < 50; i++) assert.match(newId(), /^b[a-z0-9]{10}$/);
});

test('numbers and dates read short', () => {
  assert.equal(compactCount(214), '214');
  assert.equal(compactCount(1234), '1.2K');
  assert.equal(compactCount(48_200), '48K');
  assert.equal(compactCount(2_350_000), '2.3M');
  assert.equal(joinedWord('2026-10-04T12:00:00Z'), "OCT '26");
  assert.equal(joinedWord(null), '');
});

test('weekdays come from session starts, monday first', () => {
  const on = weekdaysOf(['2026-11-23T20:00:00', '2026-11-29T20:00:00', 'nope']);
  assert.deepEqual(on, [true, false, false, false, false, false, true]);
});

test('moving keeps every block', () => {
  assert.deepEqual(moved(['a', 'b', 'c'], 0, 2), ['b', 'c', 'a']);
  assert.deepEqual(moved(['a', 'b', 'c'], 2, 0), ['c', 'a', 'b']);
  assert.deepEqual(moved(['a', 'b'], 5, 0), ['a', 'b']);
});

test('blank blocks stay off the viewer page', () => {
  assert.equal(isBlank(blankBlock('text'), 0), true);
  assert.equal(isBlank(blankBlock('text', { md: 'hi' }), 0), false);
  assert.equal(isBlank(blankBlock('socials'), 0), true);
  assert.equal(isBlank(blankBlock('socials'), 2), false);
  assert.equal(isBlank(blankBlock('image'), 0), true);
  assert.equal(isBlank(blankBlock('stats'), 0), false);
  assert.equal(blockWord(blankBlock('text', { md: '### hi there' })), 'text · hi there');
  assert.equal(kindWord('buttons'), 'links');
  assert.equal(kindWord('gallery'), 'gallery');
  assert.equal(blockWord(blankBlock('buttons', { items: [{ file: 0, label: 'discord', href: '' }] })), 'links · discord');
});

test('an image block has no caption, even an old saved one', () => {
  assert.equal(blockWord(blankBlock('image', { file: 3, title: 'my desk' })), 'image');
  assert.equal(blockWord(blankBlock('panel', { title: 'setup' })), 'panel · setup');
});

test('colors are #rrggbb in lowercase or nothing', () => {
  assert.equal(cleanHex('#FF00AA'), '#ff00aa');
  assert.equal(cleanHex(' 1fa58c '), '#1fa58c');
  for (const bad of ['', '#fff', 'red', '#12345g', '#1234567', 'url(x)']) assert.equal(cleanHex(bad), null);
  for (const hex of ['#000000', '#ffffff', '#5b3ea6', '#1fa58c', '#c4772b', '#ff0000', '#00ff00', '#0000ff', '#808080']) assert.equal(hsvToHex(hexToHsv(hex)), hex);
  assert.deepEqual(hexToHsv('#ff0000'), { h: 0, s: 1, v: 1 });
  assert.equal(hsvToHex({ h: 120, s: 1, v: 1 }), '#00ff00');
  assert.equal(inkOn('#ffffff'), '#000000');
  assert.equal(inkOn('#0d1530'), '#ffffff');
});

test('a block on the wire carries only good colors', () => {
  const b = wireBlock(blankBlock('heading', { accent: '#ABCDEF', paint: 'nope', ink: '#ffffff', from: '#0D1530', to: '#fff' }));
  assert.deepEqual([b.accent, b.paint, b.ink, b.edge, b.tint, b.from, b.to], ['#abcdef', '', '#ffffff', '', '', '#0d1530', '']);
});

const at = (id: string, col: number, row: number, w: number, h: number) => blankBlock('divider', { id, col, row, w, h });
const rect = (b: { col: number; row: number; w: number; h: number }) => [b.col, b.row, b.w, b.h];

test('the grid constants match the server', () => {
  const rs = fs.readFileSync(path.join(import.meta.dirname, '../../api/src/about_blocks.rs'), 'utf8');
  const num = (name: string) => Number(new RegExp(`const ${name}: i64 = (\\d+);`).exec(rs)?.[1]);
  assert.equal(COLS, 10);
  assert.equal(num('COLS'), COLS);
  assert.equal(num('ROWS_MAX'), ROWS_MAX);
  assert.equal(num('H_MAX'), H_MAX);
  assert.equal(SPARE, 20);
});

test('old 12-column rows map their edges onto 10 columns', () => {
  const cases: [number[], [number, number][]][] = [
    [[3, 3, 3, 3], [[1, 3], [4, 2], [6, 3], [9, 2]]],
    [[4, 4, 4], [[1, 3], [4, 4], [8, 3]]],
    [[6, 6], [[1, 5], [6, 5]]],
    [[8, 4], [[1, 7], [8, 3]]],
    [[12], [[1, 10]]]
  ];
  for (const [old, want] of cases) {
    const out = flowed(old.map((span, i) => ({ ...blankBlock('divider', { id: `d${i}` }), span })));
    assert.deepEqual(out.map((b) => [b.col, b.w]), want, String(old));
    assert.ok(out.every((b) => b.row === 1 && b.h === 1));
    assert.ok(out.every((b) => !('span' in b)));
  }
});

test('old rows stack by their tallest block, the same as the server', () => {
  const kinds: [Parameters<typeof blankBlock>[0], number][] = [['image', 6], ['socials', 4], ['heading', 12], ['stats', 4], ['stats', 4], ['stats', 4], ['text', 8]];
  const out = flowed(kinds.map(([kind, span], i) => ({ ...blankBlock(kind, { id: `b${i}` }), span })));
  assert.deepEqual(out.map(rect), [[1, 1, 5, 3], [6, 1, 3, 1], [1, 4, 10, 2], [1, 6, 3, 1], [4, 6, 4, 1], [8, 6, 3, 1], [1, 7, 7, 2]]);
  assert.equal(flowed([{ ...blankBlock('text', { md: 'word '.repeat(60) }), span: 6 }])[0]?.h, 3);
  assert.deepEqual(rect(flowed([{ ...blankBlock('text'), span: 0 }])[0]!), [1, 1, 5, 2]);
});

test('a page with no places is laid out once, and clashes move down', () => {
  const legacy = [{ ...blankBlock('divider', { id: 'a' }), span: 6, col: 0, row: 0, w: 0, h: 0 }, { ...blankBlock('divider', { id: 'b' }), span: 6, col: 0, row: 0, w: 0, h: 0 }];
  assert.deepEqual(gridded(legacy).map(rect), [[1, 1, 5, 1], [6, 1, 5, 1]]);
  const out = gridded([at('a', 1, 1, 4, 2), at('b', 2, 2, 3, 3), at('c', 9, 1, 5, 1), at('d', 1, 0, 2, 30)]);
  assert.deepEqual(out.map(rect), [[1, 1, 4, 2], [2, 3, 3, 3], [6, 1, 5, 1], [1, 6, 2, 20]]);
});

test('blocks overlap only when they share a cell', () => {
  assert.equal(overlaps({ col: 1, row: 1, w: 4, h: 2 }, { col: 4, row: 2, w: 2, h: 1 }), true);
  assert.equal(overlaps({ col: 1, row: 1, w: 4, h: 2 }, { col: 5, row: 1, w: 2, h: 2 }), false);
  assert.equal(overlaps({ col: 1, row: 1, w: 4, h: 2 }, { col: 1, row: 3, w: 4, h: 1 }), false);
  const list = [at('a', 1, 1, 4, 2)];
  assert.equal(fits(list, { col: 5, row: 1, w: 6, h: 2 }), true);
  assert.equal(fits(list, { col: 5, row: 1, w: 7, h: 2 }), false);
  assert.equal(fits(list, { col: 1, row: 1, w: 4, h: 2 }, 'a'), true);
  assert.equal(fits([], { col: 1, row: 99, w: 1, h: 3 }), false);
  assert.equal(fits([], { col: 1, row: 1, w: 1, h: 21 }), false);
});

test('a new block fills the free run of its row', () => {
  const list = [at('a', 1, 1, 3, 2), at('b', 9, 1, 2, 1)];
  assert.deepEqual(freeRun(list, 5, 1, 2), { col: 4, row: 1, w: 5, h: 2 });
  assert.deepEqual(freeRun(list, 9, 2, 3), { col: 4, row: 2, w: 7, h: 3 });
  assert.deepEqual(freeRun([at('a', 1, 1, 3, 2), at('c', 6, 3, 1, 1)], 5, 2, 3), { col: 4, row: 2, w: 7, h: 1 });
  assert.equal(freeRun(list, 2, 1, 1), null);
  assert.deepEqual(freeRun([], 3, 5, 2), { col: 1, row: 5, w: 10, h: 2 });
});

test('resizing stops at a neighbour, and spare rows follow the last row', () => {
  const list = [at('a', 1, 1, 3, 2), at('b', 7, 1, 2, 1), at('c', 1, 5, 2, 1)];
  assert.deepEqual(biggest(list, list[0]!), { w: 6, h: 4 });
  assert.equal(usedRows(list), 5);
  assert.equal(editRows([]), 30);
  assert.equal(editRows(list), 30);
  assert.equal(editRows([at('z', 1, 40, 1, 3)]), 62);
  assert.equal(editRows([], 15), 35);
  assert.equal(editRows([at('z', 1, 90, 1, 3)]), ROWS_MAX);
  assert.deepEqual(freeSpot(list, 4, 1), { col: 4, row: 2, w: 4, h: 1 });
  assert.deepEqual(readingOrder([at('x', 5, 2, 1, 1), at('y', 1, 3, 1, 1), at('z', 1, 2, 1, 1)]).map((b) => b.id), ['z', 'x', 'y']);
});
