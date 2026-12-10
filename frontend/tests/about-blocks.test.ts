import assert from 'node:assert/strict';
import { test } from 'node:test';

import fs from 'node:fs';
import path from 'node:path';

import { AFTER_DRAG, STRAY_TAP, tapOpens } from '../src/shared-components/about/gesture.ts';
import {
  ADD_KINDS,
  PICK_COLS,
  PICK_GRID,
  RETIRED_KINDS,
  isVideo,
  pickCols,
  boldHeads,
  htmlToMarkdown,
  BLOCK_KINDS,
  GRID_PRESETS,
  ITEMS_MAX,
  LEGACY_COLS,
  NEW_COLS,
  biggest,
  blankBlock,
  cellAtPoint,
  cellPx,
  colsOf,
  covering,
  editRows,
  firstEmpty,
  fits,
  fitsIn,
  occupancy,
  occupant,
  flowed,
  freeRun,
  freeSpot,
  gapFor,
  gridded,
  hMax,
  onGrid,
  overlaps,
  presetOf,
  rescaled,
  startRows,
  rowsFor,
  rowsMax,
  rowsMin,
  spareRows,
  starterBlock,
  unitPx,
  withCols,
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
  WANTS,
  wireBlock,
  DAY_MAX,
  dayNotes,
  dayStep,
  hasNotes,
  todayIndex,
  withDay,
  dayShows,
  grown,
  reach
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
  assert.equal(kindWord('image'), 'media');
  assert.equal(blankBlock('image').kind, 'image');
  assert.equal(blockWord(blankBlock('buttons', { items: [{ file: 0, label: 'discord', href: '' }] })), 'links · discord');
});

test('an image block has no caption, even an old saved one', () => {
  assert.equal(blockWord(blankBlock('image', { file: 3, title: 'my desk' })), 'media');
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

const L = LEGACY_COLS;

test('the grid constants match the server', () => {
  const rs = fs.readFileSync(path.join(import.meta.dirname, '../../api/src/about_blocks.rs'), 'utf8');
  const num = (name: string) => Number(new RegExp(`const ${name}: i64 = (\\d+);`).exec(rs)?.[1]);
  assert.equal(LEGACY_COLS, 10);
  assert.equal(num('LEGACY_COLS'), LEGACY_COLS);
  assert.equal(num('ROWS_MAX'), rowsMax(L));
  assert.equal(num('H_MAX'), hMax(L));
  const presets = /GRID_PRESETS: \[\(&str, i64\); 3\] = \[(.*)\];/.exec(rs)?.[1] ?? '';
  const theirs = Object.fromEntries([...presets.matchAll(/\("(\w+)", (\d+)\)/g)].map((m) => [m[1], Number(m[2])]));
  assert.deepEqual(theirs, { ...GRID_PRESETS });
  assert.equal(NEW_COLS, GRID_PRESETS.normal);
});

test('ten columns keep today’s caps, and the caps scale with the columns', () => {
  assert.deepEqual([rowsMax(L), hMax(L), rowsMin(L), spareRows(L)], [100, 20, 10, 20]);
  assert.deepEqual([rowsMax(GRID_PRESETS.large), hMax(GRID_PRESETS.large)], [320, 64]);
  assert.deepEqual([rowsMax(GRID_PRESETS.small), hMax(GRID_PRESETS.small)], [80, 16]);
  assert.deepEqual([rowsMin(GRID_PRESETS.normal), spareRows(GRID_PRESETS.normal)], [16, 32]);
  assert.equal(onGrid({ col: 30, row: 1, w: 3, h: 1 }, GRID_PRESETS.large), true);
  assert.equal(onGrid({ col: 31, row: 1, w: 3, h: 1 }, GRID_PRESETS.large), false);
  assert.equal(onGrid({ col: 1, row: 318, w: 1, h: 3 }, GRID_PRESETS.large), true);
  assert.equal(onGrid({ col: 1, row: 79, w: 1, h: 3 }, GRID_PRESETS.small), false);
  assert.equal(onGrid({ col: 1, row: 1, w: 1, h: 64 }, GRID_PRESETS.large), true);
  assert.equal(onGrid({ col: 1, row: 1, w: 1, h: 21 }, L), false);
  assert.equal(editRows([], GRID_PRESETS.large), 96);
  assert.equal(editRows([at('z', 1, 300, 1, 3)], GRID_PRESETS.large), 320);
});

test('presets are named, and anything else reads as ten columns', () => {
  assert.equal(presetOf(GRID_PRESETS.small), 'small');
  assert.equal(presetOf(GRID_PRESETS.normal), 'normal');
  assert.equal(presetOf(GRID_PRESETS.large), 'large');
  assert.equal(presetOf(L), null);
  assert.equal(colsOf(GRID_PRESETS.large), GRID_PRESETS.large);
  assert.equal(colsOf(L), L);
  for (const bad of [undefined, null, 0, 12, '16']) assert.equal(colsOf(bad), L);
  assert.equal(withCols({ blocks: [] } as unknown as Parameters<typeof withCols>[0]).cols, L);
  assert.equal(starterBlock('text', GRID_PRESETS.large).w, GRID_PRESETS.large);
});

test('the gap tightens on the large grid and cells stay square', () => {
  assert.equal(gapFor(GRID_PRESETS.small), 8);
  assert.equal(gapFor(GRID_PRESETS.normal), 8);
  assert.equal(gapFor(L), 8);
  assert.equal(gapFor(GRID_PRESETS.large), 4);
  assert.equal(cellPx(732, L), 66);
  assert.equal(cellPx(1000, GRID_PRESETS.large), (1000 - 31 * 4) / 32);
  assert.equal(unitPx(L), 66);
  assert.equal(unitPx(GRID_PRESETS.normal) * GRID_PRESETS.normal, unitPx(L) * L);
});

test('text height keeps its size across densities', () => {
  const b = blankBlock('text', { md: 'word '.repeat(60) });
  assert.equal(rowsFor(b, 5, L), 3);
  assert.equal(rowsFor(b, 8, GRID_PRESETS.normal), 5);
  assert.equal(rowsFor(b, 16, GRID_PRESETS.large), 9);
  assert.equal(rowsFor(b, 4, GRID_PRESETS.small), 3);
});

test('rescaling keeps sizes, never drops below a cell, and pushes clashes down', () => {
  const ten = [at('a', 1, 1, 5, 2), at('b', 6, 1, 5, 2), at('c', 1, 3, 10, 4)];
  const up = rescaled(ten, L, GRID_PRESETS.large);
  assert.deepEqual(up.map(rect), [
    [1, 1, 16, 6],
    [17, 1, 16, 6],
    [1, 7, 32, 13]
  ]);
  assert.ok(up.every((b) => onGrid(b, GRID_PRESETS.large)));
  const sixteen = [at('a', 1, 1, 8, 4), at('b', 9, 1, 8, 4), at('c', 1, 5, 16, 2)];
  const there = rescaled(rescaled(sixteen, GRID_PRESETS.normal, GRID_PRESETS.large), GRID_PRESETS.large, GRID_PRESETS.normal);
  assert.deepEqual(there.map(rect), sixteen.map(rect));
  const tiny = rescaled([at('a', 1, 1, 1, 1), at('b', 2, 1, 1, 1), at('c', 3, 1, 1, 1)], GRID_PRESETS.large, GRID_PRESETS.small);
  assert.ok(tiny.every((b) => b.w >= 1 && b.h >= 1));
  assert.deepEqual(tiny.map(rect), [
    [1, 1, 1, 1],
    [1, 2, 1, 1],
    [2, 1, 1, 1]
  ]);
  for (let i = 0; i < tiny.length; i++) for (let j = i + 1; j < tiny.length; j++) assert.equal(overlaps(tiny[i]!, tiny[j]!), false);
  const wide = rescaled([at('a', 1, 1, 32, 64)], GRID_PRESETS.large, GRID_PRESETS.small);
  assert.deepEqual(wide.map(rect), [[1, 1, 8, 16]]);
  const order = rescaled([at('late', 1, 5, 2, 1), at('early', 1, 1, 2, 1)], L, GRID_PRESETS.normal);
  assert.deepEqual(
    order.map((b) => b.id),
    ['late', 'early']
  );
  assert.deepEqual(rescaled(ten, L, L), ten);
});

test('rescaling a crowded page still leaves every block on the grid without overlaps', () => {
  const page = Array.from({ length: 60 }, (_, i) => at(`b${i}`, (i % 16) + 1, Math.floor(i / 16) * 3 + 1, 1, 3));
  for (const to of [GRID_PRESETS.small, GRID_PRESETS.large, L]) {
    const out = rescaled(page, GRID_PRESETS.normal, to);
    assert.equal(out.length, page.length);
    assert.ok(
      out.every((b) => onGrid(b, to)),
      String(to)
    );
    for (let i = 0; i < out.length; i++) for (let j = i + 1; j < out.length; j++) assert.equal(overlaps(out[i]!, out[j]!), false, `${to} ${i} ${j}`);
  }
});

test('old 12-column rows map their edges onto 10 columns', () => {
  const cases: [number[], [number, number][]][] = [
    [
      [3, 3, 3, 3],
      [
        [1, 3],
        [4, 2],
        [6, 3],
        [9, 2]
      ]
    ],
    [
      [4, 4, 4],
      [
        [1, 3],
        [4, 4],
        [8, 3]
      ]
    ],
    [
      [6, 6],
      [
        [1, 5],
        [6, 5]
      ]
    ],
    [
      [8, 4],
      [
        [1, 7],
        [8, 3]
      ]
    ],
    [[12], [[1, 10]]]
  ];
  for (const [old, want] of cases) {
    const out = flowed(old.map((span, i) => ({ ...blankBlock('divider', { id: `d${i}` }), span })));
    assert.deepEqual(
      out.map((b) => [b.col, b.w]),
      want,
      String(old)
    );
    assert.ok(out.every((b) => b.row === 1 && b.h === 1));
    assert.ok(out.every((b) => !('span' in b)));
  }
});

test('old rows stack by their tallest block, the same as the server', () => {
  const kinds: [Parameters<typeof blankBlock>[0], number][] = [
    ['image', 6],
    ['socials', 4],
    ['heading', 12],
    ['stats', 4],
    ['stats', 4],
    ['stats', 4],
    ['text', 8]
  ];
  const out = flowed(kinds.map(([kind, span], i) => ({ ...blankBlock(kind, { id: `b${i}` }), span })));
  assert.deepEqual(out.map(rect), [
    [1, 1, 5, 3],
    [6, 1, 3, 1],
    [1, 4, 10, 2],
    [1, 6, 3, 1],
    [4, 6, 4, 1],
    [8, 6, 3, 1],
    [1, 7, 7, 2]
  ]);
  assert.equal(flowed([{ ...blankBlock('text', { md: 'word '.repeat(60) }), span: 6 }])[0]?.h, 3);
  assert.deepEqual(rect(flowed([{ ...blankBlock('text'), span: 0 }])[0]!), [1, 1, 5, 2]);
});

test('a page with no places is laid out once, and clashes move down', () => {
  const legacy = [
    { ...blankBlock('divider', { id: 'a' }), span: 6, col: 0, row: 0, w: 0, h: 0 },
    { ...blankBlock('divider', { id: 'b' }), span: 6, col: 0, row: 0, w: 0, h: 0 }
  ];
  assert.deepEqual(gridded(legacy, L).map(rect), [
    [1, 1, 5, 1],
    [6, 1, 5, 1]
  ]);
  const out = gridded([at('a', 1, 1, 4, 2), at('b', 2, 2, 3, 3), at('c', 9, 1, 5, 1), at('d', 1, 0, 2, 30)], L);
  assert.deepEqual(out.map(rect), [
    [1, 1, 4, 2],
    [2, 3, 3, 3],
    [6, 1, 5, 1],
    [1, 6, 2, 20]
  ]);
  const wide = gridded([at('a', 30, 1, 3, 1), at('b', 1, 1, 40, 70)], GRID_PRESETS.large);
  assert.deepEqual(wide.map(rect), [
    [30, 1, 3, 1],
    [1, 2, 32, 64]
  ]);
});

test('blocks overlap only when they share a cell', () => {
  assert.equal(overlaps({ col: 1, row: 1, w: 4, h: 2 }, { col: 4, row: 2, w: 2, h: 1 }), true);
  assert.equal(overlaps({ col: 1, row: 1, w: 4, h: 2 }, { col: 5, row: 1, w: 2, h: 2 }), false);
  assert.equal(overlaps({ col: 1, row: 1, w: 4, h: 2 }, { col: 1, row: 3, w: 4, h: 1 }), false);
  const list = [at('a', 1, 1, 4, 2)];
  assert.equal(fits(list, { col: 5, row: 1, w: 6, h: 2 }, L), true);
  assert.equal(fits(list, { col: 5, row: 1, w: 7, h: 2 }, L), false);
  assert.equal(fits(list, { col: 5, row: 1, w: 7, h: 2 }, GRID_PRESETS.normal), true);
  assert.equal(fits(list, { col: 1, row: 1, w: 4, h: 2 }, L, 'a'), true);
  assert.equal(fits(list, { col: 4, row: 2, w: 2, h: 1 }, GRID_PRESETS.normal), false);
  assert.equal(fits([], { col: 1, row: 99, w: 1, h: 3 }, L), false);
  assert.equal(fits([], { col: 1, row: 1, w: 1, h: 21 }, L), false);
});

test('a new block fills the free run of its row', () => {
  const list = [at('a', 1, 1, 3, 2), at('b', 9, 1, 2, 1)];
  assert.deepEqual(freeRun(list, 5, 1, L, 2), { col: 4, row: 1, w: 5, h: 2 });
  assert.deepEqual(freeRun(list, 9, 2, L, 3), { col: 4, row: 2, w: 7, h: 3 });
  assert.deepEqual(freeRun([at('a', 1, 1, 3, 2), at('c', 6, 3, 1, 1)], 5, 2, L, 3), { col: 4, row: 2, w: 7, h: 1 });
  assert.equal(freeRun(list, 2, 1, L, 1), null);
  assert.deepEqual(freeRun([], 3, 5, L, 2), { col: 1, row: 5, w: 10, h: 2 });
  assert.deepEqual(freeRun([], 3, 5, GRID_PRESETS.large, 2), { col: 1, row: 5, w: 32, h: 2 });
});

test('resizing stops at a neighbour, and spare rows follow the last row', () => {
  const list = [at('a', 1, 1, 3, 2), at('b', 7, 1, 2, 1), at('c', 1, 5, 2, 1)];
  assert.deepEqual(biggest(list, list[0]!, L), { w: 6, h: 4 });
  assert.equal(usedRows(list), 5);
  assert.equal(editRows([], L), 30);
  assert.equal(editRows(list, L), 30);
  assert.equal(editRows([at('z', 1, 40, 1, 3)], L), 62);
  assert.equal(editRows([], L, 15), 35);
  assert.equal(editRows([at('z', 1, 90, 1, 3)], L), rowsMax(L));
  assert.deepEqual(freeSpot(list, 4, 1, L), { col: 4, row: 2, w: 4, h: 1 });
  assert.deepEqual(freeSpot(list, 4, 1, GRID_PRESETS.normal), { col: 9, row: 1, w: 4, h: 1 });
  assert.deepEqual(
    readingOrder([at('x', 5, 2, 1, 1), at('y', 1, 3, 1, 1), at('z', 1, 2, 1, 1)]).map((b) => b.id),
    ['z', 'x', 'y']
  );
});

test('the occupancy map answers like covering and fits', () => {
  const list = [at('a', 1, 1, 3, 2), at('b', 5, 2, 2, 4), at('c', 9, 9, 2, 1)];
  const occ = occupancy(list, L);
  assert.equal(occ.at.length, L * rowsMax(L));
  for (let row = 1; row <= 12; row += 1) for (let col = 1; col <= L; col += 1) assert.equal(occupant(occ, col, row), covering(list, col, row), `${col}:${row}`);
  assert.equal(occupant(occ, 5, 3, 'b'), null);
  assert.equal(occupant(occ, 0, 1), null);
  assert.equal(occupant(occ, L + 1, 1), null);
  assert.equal(occupant(occ, 1, rowsMax(L) + 1), null);
  const tries = [
    { col: 3, row: 1, w: 2, h: 1 },
    { col: 4, row: 1, w: 1, h: 1 },
    { col: 4, row: 2, w: 2, h: 2 },
    { col: 7, row: 1, w: 4, h: 8 },
    { col: 9, row: 1, w: 3, h: 1 },
    { col: 1, row: rowsMax(L), w: 1, h: 2 }
  ];
  for (const r of tries) {
    assert.equal(fitsIn(occ, r), fits(list, r, L), JSON.stringify(r));
    assert.equal(fitsIn(occ, r, 'b'), fits(list, r, L, 'b'), JSON.stringify(r));
  }
  assert.deepEqual(firstEmpty(occ, 10), { col: 4, row: 1 });
  assert.deepEqual(firstEmpty(occupancy([at('a', 1, 1, L, 1)], L), 10), { col: 1, row: 2 });
  assert.equal(firstEmpty(occupancy([at('a', 1, 1, L, 1)], L), 1), null);
  assert.deepEqual(firstEmpty(occupancy([at('a', 1, 1, L, 1)], L), 1, 'a'), { col: 1, row: 1 });
});

test('a point in the grid lands in its cell, gap included', () => {
  assert.deepEqual(cellAtPoint(0, 0, 74, L, 30), { col: 1, row: 1 });
  assert.deepEqual(cellAtPoint(73.9, 73.9, 74, L, 30), { col: 1, row: 1 });
  assert.deepEqual(cellAtPoint(74, 148, 74, L, 30), { col: 2, row: 3 });
  assert.deepEqual(cellAtPoint(-5, -5, 74, L, 30), { col: 1, row: 1 });
  assert.deepEqual(cellAtPoint(10_000, 10_000, 74, L, 30), { col: L, row: 30 });
  assert.deepEqual(cellAtPoint(5, 5, 0, L, 30), { col: 6, row: 6 });
});

test('gridded keeps a block that needs no change as the same object', () => {
  const list = [at('a', 1, 1, 3, 2), at('b', 1, 2, 2, 1)];
  const out = gridded(list, L);
  assert.equal(out[0], list[0]);
  assert.notEqual(out[1], list[1]);
  assert.deepEqual(rect(out[1] ?? list[1]!), [1, 3, 2, 1]);
});

test('new blocks start at the same physical height at every density', () => {
  assert.equal(startRows('image', 10), 3);
  assert.equal(startRows('text', 10), 2);
  assert.equal(startRows('image', GRID_PRESETS.normal), 5);
  assert.equal(startRows('image', GRID_PRESETS.large), 10);
  assert.equal(startRows('divider', GRID_PRESETS.small), 1);
});

test('the add picker offers every kind except heading and the retired ones', () => {
  for (const k of ['heading', 'quote', 'divider', 'gallery', 'panel', 'buttons', 'clip'] as const) assert.ok(!ADD_KINDS.includes(k));
  assert.deepEqual(
    ADD_KINDS,
    BLOCK_KINDS.filter((k) => k !== 'heading' && k !== 'quote' && k !== 'divider' && k !== 'gallery' && k !== 'panel' && k !== 'buttons' && k !== 'clip')
  );
  assert.equal(ADD_KINDS.length, 6);
});

test('existing quote, divider, gallery, panel, links and clip blocks still load and render', () => {
  for (const k of ['quote', 'divider', 'gallery', 'panel', 'buttons', 'clip'] as const) {
    assert.ok(BLOCK_KINDS.includes(k));
    assert.ok(RETIRED_KINDS.has(k));
    assert.ok(startRows(k, NEW_COLS) >= 1);
  }
  const view = aboutSrc('BlockView.tsx');
  assert.match(view, /case 'quote':/);
  assert.match(view, /case 'divider':/);
  assert.match(view, /case 'gallery':/);
  assert.match(view, /case 'panel':/);
  assert.match(view, /case 'clip':\s*return <Clip /);
  assert.match(view, /case 'buttons':\s*return <Buttons /);
});

test('quote, divider, gallery, panel, links and clip blocks cannot be duplicated', () => {
  assert.match(aboutSrc('AboutEditor.tsx'), /RETIRED_KINDS\.has\(src\.kind\)/);
  assert.match(aboutSrc('BlockTools.tsx'), /!RETIRED_KINDS\.has\(b\.kind\) && \(\s*<Button id="about-duplicate"/);
});

test('existing heading blocks still start with rows', () => {
  assert.ok(BLOCK_KINDS.includes('heading'));
  assert.ok(startRows('heading', NEW_COLS) >= 1);
});

const aboutSrc = (f: string) => fs.readFileSync(path.join(import.meta.dirname, '../src/shared-components/about', f), 'utf8');

test('pickers list kinds from ADD_KINDS', () => {
  assert.match(aboutSrc('GridParts.tsx'), /ADD_KINDS\.map/);
  assert.match(aboutSrc('AboutEditor.tsx'), /ADD_KINDS\.map/);
  assert.doesNotMatch(aboutSrc('GridParts.tsx'), /BLOCK_KINDS\.map/);
});

test('block settings live in the modal with duplicate and no layout', () => {
  const tools = aboutSrc('BlockTools.tsx');
  assert.doesNotMatch(tools, /'layout'|'style'|PHONES|ToolPop|about-tool-/);
  assert.match(tools, /about-duplicate/);
  assert.match(tools, /about-change-image/);
  const cellAndDock = aboutSrc('EditorCell.tsx') + aboutSrc('BlockActions.tsx') + aboutSrc('BlockDock.tsx');
  assert.doesNotMatch(cellAndDock, /about-copy|<BlockTools|<BlockSettings|about-change-image/);
  assert.match(aboutSrc('BlockActions.tsx'), /!RETIRED_KINDS\.has\(b\.kind\) && \(\s*<Tooltip content="duplicate"/);
  assert.doesNotMatch(aboutSrc('EditorCell.tsx'), /about-delete|about-cell-duplicate|role="toolbar"/);
  assert.match(aboutSrc('AboutEditor.tsx'), /\{blockNodes\}\s*\{actions\}/);
  assert.doesNotMatch(aboutSrc('EditorCell.tsx'), /about-grip|RiDraggable/);
  assert.match(aboutSrc('BlockModal.tsx'), /<BlockSettings/);
});

test('a tap opens the block modal unless a drag or stray tap just ended', () => {
  assert.equal(tapOpens(1000, Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY, false), true);
  assert.equal(tapOpens(1000, 900, Number.NEGATIVE_INFINITY, false), false);
  assert.equal(tapOpens(1000, 1000 - AFTER_DRAG, Number.NEGATIVE_INFINITY, false), true);
  assert.equal(tapOpens(1000, Number.NEGATIVE_INFINITY, 700, true), false);
  assert.equal(tapOpens(1000, Number.NEGATIVE_INFINITY, 700, false), true);
  assert.equal(tapOpens(1000, Number.NEGATIVE_INFINITY, 1000 - STRAY_TAP, true), true);
});

test('cells open the modal on click and drags stamp the end time', () => {
  const editor = aboutSrc('AboutEditor.tsx');
  const click = editor.slice(editor.indexOf('const cellClick'), editor.indexOf('const sizeTo'));
  assert.match(click, /tapOpens\(e\.timeStamp, dragged\.current, stray\.current, scaled\)/);
  assert.match(click, /openModal\(b\.id\)/);
  assert.doesNotMatch(click, /pickPicture|changePicture/);
  assert.match(editor, /if \(p\.live\) dragged\.current = ev\.timeStamp;/);
  assert.doesNotMatch(editor, /cellDoubleClick/);
  assert.match(aboutSrc('EditorCell.tsx'), /editable: false/);
});

test('the block modal stacks, traps focus and closes on escape', () => {
  const modal = aboutSrc('BlockModal.tsx');
  assert.match(modal, /useStackedWindow\(root, 'about-block'\)/);
  assert.match(modal, /aria-modal="true"/);
  assert.match(modal, /e\.key === 'Escape'/);
  assert.match(modal, /e\.key !== 'Tab'/);
  assert.match(modal, /prefers-reduced-motion: reduce/);
  assert.doesNotMatch(modal, /z-\[|zIndex/);
});

test('text rich text round trips bold and regular', () => {
  const md = '**hi** there\nsecond line';
  const html = markdownToHtml(md);
  assert.equal(html, '<p><strong>hi</strong> there<br>second line</p>');
  assert.equal(htmlToMarkdown(html), md);
  assert.equal(htmlToMarkdown('<p><b>bold</b> and plain</p>'), '**bold** and plain');
  assert.equal(htmlToMarkdown(markdownToHtml('')), '');
});

test('text rich text never passes raw html through', () => {
  const html = markdownToHtml('<img src=x onerror=alert(1)> **ok** <script>x</script>');
  assert.doesNotMatch(html, /<img|<script/);
  assert.match(html, /<strong>ok<\/strong>/);
  assert.doesNotMatch(aboutSrc('HtmlView.tsx') + aboutSrc('BlockView.tsx'), /dangerouslySetInnerHTML/);
});

test('legacy text titles become a bold first line', () => {
  assert.equal(boldHeads('### hi\na few words about you.'), '**hi**\n\na few words about you.');
  assert.equal(boldHeads('## big\n\nbody\n### next'), '**big**\n\nbody\n\n**next**');
  assert.equal(boldHeads('### **already**'), '**already**');
  assert.equal(boldHeads('plain **text**'), 'plain **text**');
  assert.equal(markdownToHtml(boldHeads('### hi\na few words about you.')), '<p><strong>hi</strong></p><p>a few words about you.</p>');
  assert.equal(htmlToMarkdown(markdownToHtml(boldHeads('### hi\nbody'))), '**hi**\n\nbody');
});

test('new text blocks start empty for the placeholder', () => {
  assert.equal(starterBlock('text', NEW_COLS).md, '');
  assert.match(aboutSrc('BlockView.tsx'), /'write something'/);
});

test('picker arrow keys step by the rendered column count', () => {
  assert.equal(pickCols(8), 4);
  assert.equal(pickCols(7), 4);
  assert.equal(pickCols(6), 3);
  assert.equal(PICK_COLS, pickCols(ADD_KINDS.length));
  assert.ok(PICK_GRID[PICK_COLS]);
  assert.ok(ADD_KINDS.length > PICK_COLS * (Math.ceil(ADD_KINDS.length / PICK_COLS) - 1));
  const src = aboutSrc('GridParts.tsx');
  assert.match(src, /e\.key === 'ArrowDown' \? PICK_COLS : e\.key === 'ArrowUp' \? -PICK_COLS/);
  assert.match(src, /id="about-cell-picker"[\s\S]*?PICK_GRID\[PICK_COLS\]\s*\)\}\s*>\s*\{ADD_KINDS\.map/);
  assert.doesNotMatch(src, /const PICK_COLS =/);
  assert.equal(PICK_COLS, 3);
  assert.equal(Math.ceil(ADD_KINDS.length / PICK_COLS), 2);
  assert.match(aboutSrc('AboutEditor.tsx'), /cn\('grid gap-2 pb-2', PICK_GRID\[PICK_COLS\]\)\}>\s*\{ADD_KINDS\.map/);
});

test('image blocks play a video when the file is one', () => {
  const base = blankBlock('image');
  assert.equal(isVideo(base), false);
  assert.equal(isVideo({ ...base, file: 4 }), false);
  assert.equal(isVideo({ ...base, file: 4, video: true }), true);
  assert.equal(isVideo({ ...base, file: 0, video: true }), false);
  assert.equal(isVideo({ ...blankBlock('clip'), file: 4 }), true);
  assert.equal(isVideo({ ...blankBlock('sound'), file: 4, video: true }), false);
  const view = aboutSrc('BlockView.tsx');
  const pic = view.slice(view.indexOf('function Picture('), view.indexOf('function Gallery('));
  assert.match(pic, /if \(isVideo\(b\)\)[\s\S]*<Player src=\{fileSrc\(name, b\.file\)\}/);
  assert.match(pic, /<img/);
  const clip = view.slice(view.indexOf('function Clip('), view.indexOf('function Sound('));
  assert.match(clip, /<TitleRow b=\{b\} ink=\{ink\} \/>\s*<Player src=\{fileSrc\(name, b\.file\)\} className="aspect-video" \/>/);
  const player = view.slice(view.indexOf('function Player('), view.indexOf('function Clip('));
  assert.match(player, /preload="metadata"/);
  assert.match(player, /playsInline/);
  assert.match(player, /controls=\{on\}/);
});

test('the image picker takes videos and skips crop for them', () => {
  const editor = aboutSrc('AboutEditor.tsx');
  assert.match(editor, /id="about-picture-file" type="file" accept="image\/\*,video\/mp4,video\/webm"/);
  assert.match(editor, /if \(isVideoFile\(file\)\) await placeVideo\(id, file\);\s*else await cropAndPlace\(id, file\);/);
  assert.match(editor, /patch\(id, \{ file: saved, video: true \}\)/);
  assert.match(editor, /patch\(id, \{ file: saved, video: false \}\)/);
  assert.match(editor, /if \(b\.file === 0 \|\| isVideo\(b\)\) \{\s*pickPicture\(id\);/);
  const tools = aboutSrc('BlockTools.tsx');
  assert.match(tools, /isVideo\(b\) \? 'change' : 'crop or change'/);
  assert.doesNotMatch(tools, /new Set\(\['clip', 'sound', 'stats'\]\)/);
});

test('gallery has no settings editor', () => {
  const tools = aboutSrc('BlockTools.tsx');
  assert.doesNotMatch(tools, /'gallery'/);
  assert.doesNotMatch(tools, /about-.*item-add|add a tile/);
});

test('panel settings show only size, style and delete, and new blocks never seed a panel', () => {
  const tools = aboutSrc('BlockTools.tsx');
  assert.doesNotMatch(tools, /'panel', 'clip'/);
  assert.match(tools, /wants\.href && !RETIRED_KINDS\.has\(b\.kind\)/);
  assert.doesNotMatch(tools, /wants\.button/);
  for (const k of ADD_KINDS) assert.notEqual(starterBlock(k, NEW_COLS).kind, 'panel');
});

test('schedule days start on today in local time', () => {
  assert.equal(todayIndex(new Date(2026, 11, 7)), 0);
  assert.equal(todayIndex(new Date(2026, 11, 13)), 6);
  const view = aboutSrc('BlockView.tsx');
  assert.match(view, /useState\(today\)/);
  assert.match(view, /aria-current=\{i === today \? 'date' : undefined\}/);
  assert.match(aboutSrc('BlockModal.tsx'), /useState\(todayIndex\)/);
});

test('schedule day tabs move with the arrow keys and wrap', () => {
  assert.equal(dayStep(0, 'ArrowRight'), 1);
  assert.equal(dayStep(6, 'ArrowRight'), 0);
  assert.equal(dayStep(0, 'ArrowLeft'), 6);
  assert.equal(dayStep(4, 'Home'), 0);
  assert.equal(dayStep(2, 'End'), 6);
  assert.equal(dayStep(2, 'Enter'), null);
  assert.equal(dayStep(2, 'ArrowDown'), null);
});

test('old schedule blocks have no day descriptions and stay that way', () => {
  const old = blankBlock('schedule', { title: "when i'm on" });
  assert.equal(old.days, undefined);
  assert.deepEqual(dayNotes(old), ['', '', '', '', '', '', '']);
  assert.equal(hasNotes(old), false);
  assert.equal('days' in wireBlock(old), false);
  assert.deepEqual(dayNotes({ days: ['a', 'b'] }), ['a', 'b', '', '', '', '', '']);
});

test('editing a day keeps the rest and caps the length', () => {
  const b = blankBlock('schedule');
  const one = withDay(b, 2, 'just chatting\r\nlate\tnight');
  assert.deepEqual(one, ['', '', 'just chatting\nlate night', '', '', '', '']);
  const two = withDay({ days: one }, 5, 'x'.repeat(900));
  assert.equal(DAY_MAX, 500);
  assert.equal(two[2], 'just chatting\nlate night');
  assert.equal(two[5]?.length, DAY_MAX);
  assert.deepEqual(withDay({ days: one }, 2, ''), []);
});

test('block style is flat colors only, old accent and image fills still render', () => {
  for (const kind of BLOCK_KINDS) assert.ok(['none', 'card'].includes(blankBlock(kind).fill), kind);
  assert.equal(blankBlock('heading').fill, 'card');
  const tools = aboutSrc('BlockTools.tsx');
  assert.doesNotMatch(tools, /FILLS|ACCENTS|about-set-fill|about-set-accent|about-set-bg|label="gradient"|label="accent"/);
  assert.match(tools, /<Swatch/);
  assert.doesNotMatch(tools, /LINKY|shown.push\('tint'\)|uppercase/);
  assert.match(tools, /fill: 'card'/);
  const view = aboutSrc('BlockView.tsx');
  assert.match(view, /b\.fill === 'accent'/);
  assert.match(view, /b\.fill === 'image' && b\.bg > 0/);
  assert.match(view, /blendBg\(b\)/);
});

test('a text block with a link is one anchor through the leave check and never shows the url', () => {
  const view = aboutSrc('BlockView.tsx');
  const text = /function TextBlock[\s\S]*?\n}\n/.exec(view)?.[0] ?? '';
  assert.match(text, /<ExternalLink\s+id=\{`about-text-link-\$\{b\.id\}`\}[^>]*href=\{b\.href\}\s+from=\{FROM\}/);
  assert.match(text, /const linked = Boolean\(b\.href\) && !ink && !edit;/);
  assert.match(text, /<HtmlView html=\{html\} plain=\{linked\}/);
  assert.doesNotMatch(text, /MoreLink|shortLink/);
  assert.doesNotMatch(text, /title=|shadow|ring-/);
  const html = fs.readFileSync(path.join(import.meta.dirname, '../src/shared-components/about/HtmlView.tsx'), 'utf8');
  assert.match(html, /if \(plain\)\s*return \(\s*<span data-link/);
  const ext = fs.readFileSync(path.join(import.meta.dirname, '../src/shared-components/ExternalLink.tsx'), 'utf8');
  assert.match(ext, /store\.get\(linkWarningAtom\)/);
});

test('text links keep only http and https addresses', () => {
  assert.equal(WANTS.text.href, true);
  const bad = wireBlock(blankBlock('text', { md: 'hi', href: 'javascript:alert(1)' }));
  assert.equal(bad.href, '');
  assert.equal(wireBlock(blankBlock('text', { md: 'hi', href: 'ftp://x.example' })).href, '');
  assert.equal(wireBlock(blankBlock('text', { md: 'hi', href: 'kit.co/wolf' })).href, 'https://kit.co/wolf');
  assert.equal(wireBlock(blankBlock('text', { md: 'hi', href: 'https://kit.co/wolf' })).href, 'https://kit.co/wolf');
  assert.equal(cleanLink('javascript:alert(1)'), null);
  assert.match(aboutSrc('BlockTools.tsx'), /<LinkInput id=\{id\('href'\)\} value=\{b\.href\}/);
});

test('old links blocks keep their buttons and new blocks never seed one', () => {
  const view = aboutSrc('BlockView.tsx');
  assert.match(view, /function Buttons[\s\S]*?<ExternalLink data-link key=\{`\$\{item\.label\}-\$\{i\}`\} href=\{item\.href\} from=\{FROM\}/);
  assert.ok(RETIRED_KINDS.has('buttons'));
  for (const k of ADD_KINDS) assert.notEqual(starterBlock(k, NEW_COLS).kind, 'buttons');
  const old = wireBlock(blankBlock('buttons', { items: [{ file: 0, label: 'discord', href: 'discord.gg/x' }] }));
  assert.equal(old.kind, 'buttons');
  assert.equal(old.items[0]?.href, 'https://discord.gg/x');
});

test('phones render the same grid as desktop, scaled to fit', () => {
  const page = { blocks: [], cols: 16, pcols: 3, followers: 0, streams: 0, joined: null, avatar: null, socials: { links: [] } } as unknown as Parameters<typeof withCols>[0];
  assert.equal(withCols(page).pcols, 3);
  const grid = aboutSrc('AboutGrid.tsx');
  assert.match(grid, /export function cellStyle\(b: AboutBlock\): CSSProperties \{\n  return \{ gridColumn: `\$\{b\.col\} \/ span \$\{b\.w\}`, gridRow: `\$\{b\.row\} \/ span \$\{b\.h\}` \};/);
  assert.doesNotMatch(grid, /grid-cols-2|shownOn|phoneColumns/);
  const view = aboutSrc('PageView.tsx');
  assert.match(view, /zoom: fit/);
  assert.doesNotMatch(view, /phone|readingOrder/);
  for (const f of ['AboutSettings.tsx', 'AboutEditor.tsx', 'EditorCell.tsx', 'BlockView.tsx', 'AboutDoc.tsx']) assert.doesNotMatch(aboutSrc(f), /phone=\{|pcols=|about-view|PHONE_PRESETS/, f);
});

test('a schedule day is the whole body and falls back to the old shared text', () => {
  const notes = ['gaming', '', '', '', '', '', ''];
  assert.equal(dayShows(notes, 0, 'old text'), 'day');
  assert.equal(dayShows(notes, 1, 'old text'), 'shared');
  assert.equal(dayShows(notes, 1, '  '), 'none');
  assert.equal(dayShows(['  ', '', '', '', '', '', ''], 0, ''), 'none');
  const view = aboutSrc('BlockView.tsx');
  assert.doesNotMatch(view, /<ul aria-label="days streamed/);
  assert.doesNotMatch(aboutSrc('BlockTools.tsx'), /about-set-day/);
});

test('resize grows from every edge and corner within the grid', () => {
  const r = { col: 4, row: 4, w: 3, h: 3 };
  assert.deepEqual(grown(r, 'w', -2, 0, 16, 12, 60), { col: 2, row: 4, w: 5, h: 3 });
  assert.deepEqual(grown(r, 'n', 0, -5, 16, 12, 60), { col: 4, row: 1, w: 3, h: 6 });
  assert.deepEqual(grown(r, 'nw', 9, 9, 16, 12, 60), { col: 6, row: 6, w: 1, h: 1 });
  assert.deepEqual(grown(r, 'se', 20, 20, 16, 12, 60), { col: 4, row: 4, w: 13, h: 12 });
  assert.deepEqual(reach(r, 'e', 5, 0, 16, 12, 60, (x) => x.col + x.w - 1 <= 8), { col: 4, row: 4, w: 5, h: 3 });
});
