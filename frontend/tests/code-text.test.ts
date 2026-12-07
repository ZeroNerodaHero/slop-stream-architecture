import assert from 'node:assert/strict';
import { test } from 'node:test';

import { codeFree, splitCode, trimBlankLines, unfence } from '../src/infra/code-text.ts';

test('text without backticks stays whole', () => {
  assert.deepEqual(splitCode('hi there'), ['hi there']);
  assert.deepEqual(splitCode(''), ['']);
});

test('inline code is split out', () => {
  assert.deepEqual(splitCode('run `npm ci` now'), ['run ', { code: 'npm ci', block: false }, ' now']);
  assert.deepEqual(splitCode('`a` and `b`'), [{ code: 'a', block: false }, ' and ', { code: 'b', block: false }]);
});

test('double backticks hold a single backtick', () => {
  assert.deepEqual(splitCode('use `` a ` b `` here'), ['use ', { code: 'a ` b', block: false }, ' here']);
  assert.deepEqual(splitCode('``x`y``'), [{ code: 'x`y', block: false }]);
});

test('a lone or empty backtick stays text', () => {
  assert.deepEqual(splitCode('it`s fine'), ['it`s fine']);
  assert.deepEqual(splitCode('empty `` here'), ['empty `` here']);
  assert.deepEqual(splitCode('blank ` ` here'), ['blank ` ` here']);
});

test('a fence with a language tag', () => {
  assert.deepEqual(splitCode('look\n```ts\nconst a = 1;\n  return a;\n```\nok'), [
    'look',
    { code: 'const a = 1;\n  return a;', block: true, lang: 'ts' },
    'ok'
  ]);
});

test('a fence without a tag, on one line or many', () => {
  assert.deepEqual(splitCode('```echo hi```'), [{ code: 'echo hi', block: true }]);
  assert.deepEqual(splitCode('```\nline one\nline two\n```'), [{ code: 'line one\nline two', block: true }]);
  assert.deepEqual(splitCode('```js code```'), [{ code: 'js code', block: true }]);
});

test('an unterminated fence is plain text', () => {
  assert.deepEqual(splitCode('```ts\nconst a = 1;'), ['```ts\nconst a = 1;']);
  assert.deepEqual(splitCode('see `x` then ```oops `y`'), ['see ', { code: 'x', block: false }, ' then ```oops `y`']);
});

test('an empty fence is plain text', () => {
  assert.deepEqual(splitCode('``````'), ['``````']);
  assert.deepEqual(splitCode('```ts\n```'), ['```ts\n```']);
});

test('backticks inside a fence stay code', () => {
  assert.deepEqual(splitCode('```\nlet s = `hi ${x}`;\n```'), [{ code: 'let s = `hi ${x}`;', block: true }]);
});

test('links, mentions and emotes inside code stay plain code', () => {
  assert.deepEqual(splitCode('`https://example.com @bob :pog:`'), [{ code: 'https://example.com @bob :pog:', block: false }]);
  assert.deepEqual(splitCode('```\n<a href="x">https://evil.test</a>\n```'), [{ code: '<a href="x">https://evil.test</a>', block: true }]);
});

test('mixed text, inline and blocks', () => {
  assert.deepEqual(splitCode('hey @bob try `x`:\n```py\nprint(1)\n```\nthen https://a.test'), [
    'hey @bob try ',
    { code: 'x', block: false },
    ':',
    { code: 'print(1)', block: true, lang: 'py' },
    'then https://a.test'
  ]);
});

test('code-free text drops what is inside code', () => {
  assert.equal(codeFree('see https://a.test'), 'see https://a.test');
  assert.equal(codeFree('see `https://a.test` ok'), 'see   ok');
  assert.equal(codeFree('```\nhttps://a.test\n```'), ' ');
});

test('only blank lines at the edges are trimmed', () => {
  assert.equal(trimBlankLines('\n  \n    indented\n\n\n  more  \n\n'), '    indented\n\n\n  more');
  assert.equal(trimBlankLines('   '), '');
  assert.equal(trimBlankLines('  hi  '), 'hi');
  assert.equal(trimBlankLines('\n\n  hi\n'), 'hi');
  assert.equal(trimBlankLines('  if x:\n    go()'), '  if x:\n    go()');
});

test('copying a code message drops the fences', () => {
  assert.equal(unfence('```ts\nconst a = 1;\n```'), 'const a = 1;');
  assert.equal(unfence('look\n```\nline one\nline two\n```\nok'), 'look\nline one\nline two\nok');
  assert.equal(unfence('run `npm ci` now'), 'run npm ci now');
  assert.equal(unfence('no code here'), 'no code here');
  assert.equal(unfence('it`s fine'), 'it`s fine');
});

test('copying runs the words through the emote names but leaves code as typed', () => {
  const plain = (words: string) => words.replaceAll(':e1:', 'kek');
  assert.equal(unfence('hi :e1:', plain), 'hi kek');
  assert.equal(unfence(':e1:\n```\n:e1:\n```', plain), 'kek\n:e1:');
});
