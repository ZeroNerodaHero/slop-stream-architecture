import assert from 'node:assert/strict';
import { test } from 'node:test';

import { audit, keyOf, problems, SQUARE } from '../scripts/shape-audit.mjs';
import { cn } from '../src/utils/cn.ts';

test('cn keeps the outline style next to its width', () => {
  assert.equal(cn('focus-visible:outline focus-visible:outline-1 focus-visible:outline-primaryBlue'), 'focus-visible:outline focus-visible:outline-1 focus-visible:outline-primaryBlue');
  assert.equal(cn('outline outline-2', 'outline-none'), 'outline-2 outline-none');
  assert.equal(cn('outline-none', 'outline'), 'outline');
  assert.equal(cn('outline-1', 'outline-2'), 'outline-2');
  assert.equal(cn('rounded-control', 'rounded-card'), 'rounded-card');
});

test('a highlight on a bare box fails', () => {
  assert.equal(problems('h-8 w-8 hover:bg-backgroundTertiary').length, 1);
  assert.equal(problems('flex px-3 focus-visible:bg-primaryStroke/20').length, 1);
  assert.equal(problems('aria-selected:bg-primaryBlue/10 px-2').length, 1);
});

test('a hardcoded radius on a highlight fails', () => {
  assert.equal(problems('rounded-none hover:bg-backgroundTertiary').length, 1);
  assert.equal(problems('rounded-[4px] hover:border-primaryBlue').length, 1);
  assert.equal(problems('rounded-control max-md:rounded-none hover:bg-backgroundTertiary').length, 1);
});

test('the browser focus ring fails', () => {
  assert.equal(problems('rounded-control focus-visible:outline-primaryBlue').length, 1);
  assert.equal(problems('rounded-control focus-visible:outline-2 focus-visible:outline-primaryBlue').length, 1);
});

test('shaped highlights pass', () => {
  assert.deepEqual(problems('rounded-control border border-transparent hover:bg-backgroundTertiary focus-visible:border-primaryBlue focus-visible:outline-none'), []);
  assert.deepEqual(problems('rounded-avatar focus-visible:outline focus-visible:outline-2 focus-visible:outline-primaryBlue'), []);
  assert.deepEqual(problems('absolute inset-0 rounded-[inherit] focus-visible:outline focus-visible:outline-2 focus-visible:outline-primaryBlue'), []);
  assert.deepEqual(problems('hover:bg-transparent hover:text-textPrimary'), []);
});

test('every highlight in the app follows the shape', () => {
  const bad = audit().filter((x) => !(keyOf(x) in SQUARE));
  assert.deepEqual(bad.map((x) => `${x.at} ${x.hl.join(' ')}`), []);
});

test('everything left square still exists', () => {
  const keys = new Set(audit().map(keyOf));
  assert.deepEqual(Object.keys(SQUARE).filter((k) => !keys.has(k)), []);
});
