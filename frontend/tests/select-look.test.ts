import assert from 'node:assert/strict';
import { test } from 'node:test';

import fs from 'node:fs';
import path from 'node:path';

const read = (f: string) => fs.readFileSync(path.join(import.meta.dirname, '../src/shared-components', f), 'utf8');

test('select menu has 4px padding and px-3 rows on every shape', () => {
  const src = read('Select.tsx');
  assert.match(src, /const LIST = '[^']*\bp-1'/);
  assert.doesNotMatch(src, /soft:px-1|bubble:px-1/);
  assert.match(src, /const OPTION = '[^']*\bpx-3\b/);
  assert.doesNotMatch(src, /shadow|ring-|title=/);
});

test('select menu shifts so option text lines up with the trigger value', () => {
  const src = read('Select.tsx');
  assert.match(src, /a\.left - left/);
  assert.match(src, /Math\.min\(a\.right \+ right, vw - EDGE\) - Math\.max\(EDGE, a\.left - left\)/);
});

test('select options can carry their own look on the row and the trigger', () => {
  const src = read('Select.tsx');
  assert.match(src, /className\?: string;\n\}/);
  assert.match(src, /options\[chosen\]\?\.className/);
  assert.match(src, /option\.className/);
});

test('font options render in their own font', () => {
  const tools = read('about/BlockTools.tsx');
  assert.match(tools, /label: FONT_WORD\[f\], className: FONT_LOOK\[f\]/);
  for (const look of ['font-sans', 'font-mono', 'font-serif']) assert.ok(tools.includes(`'${look}'`));
});
