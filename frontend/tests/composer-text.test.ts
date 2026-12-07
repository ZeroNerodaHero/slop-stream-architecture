import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  deleteAround,
  emoteEndingAt,
  emptyHistory,
  fitInsert,
  parseComposer,
  piecesKey,
  plainPaste,
  recordEdit,
  redoEdit,
  replaceText,
  serializePieces,
  snapOffset,
  undoEdit
} from '../src/infra/composer-text.ts';
import { emoteIdsByName, emoteSections, encodeEmotesBy, gridMove, type Emote } from '../src/infra/emote-text.ts';

const POG = '0b7c6c1e-4f0a-4c1e-9d55-6a1f5d3e2b10';
const KEK = '5f0e3d2c-1b0a-4f9e-8d7c-6b5a4f3e2d1c';
const LUL = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
const ids = new Map([
  ['pog', POG],
  ['kek', KEK]
]);

test('a typed name that matches an emote becomes one piece', () => {
  assert.deepEqual(parseComposer('gg :pog: wp', ids), [
    { kind: 'text', text: 'gg ' },
    { kind: 'emote', name: 'pog', id: POG },
    { kind: 'text', text: ' wp' }
  ]);
  assert.deepEqual(parseComposer(':pog::kek:', ids), [
    { kind: 'emote', name: 'pog', id: POG },
    { kind: 'emote', name: 'kek', id: KEK }
  ]);
});

test('unknown names, half typed names and tokens stay words', () => {
  for (const text of [':nope:', ':pog', 'pog:', `<:pog:${POG}>`, ':Pog:', '']) {
    assert.equal(serializePieces(parseComposer(text, ids)), text);
    assert.ok(parseComposer(text, ids).every((p) => p.kind === 'text'), text);
  }
  assert.deepEqual(parseComposer(':pog:', new Map()), [{ kind: 'text', text: ':pog:' }]);
});

test('parsing then serializing gives back the typed text', () => {
  for (const text of ['hi :pog:', ':kek: :pog: :nope:\nline two :pog:', 'a:pog:b', '::pog::', 'emoji 🎉 :kek:']) {
    assert.equal(serializePieces(parseComposer(text, ids)), text);
  }
});

test('what the box shows as emotes is what sending turns into tokens', () => {
  const mine: Emote[] = [
    { id: POG, name: 'pog', group: 'lobby' },
    { id: KEK, name: 'kek', group: 'lobby' }
  ];
  const text = 'a :pog: b <:kek: :kek: :zzz:';
  const shownIds = parseComposer(text, emoteIdsByName(mine, new Map())).flatMap((p) => (p.kind === 'emote' ? [p.id] : []));
  const sent = [...encodeEmotesBy(text, mine, new Map()).matchAll(/<:[a-z0-9_]+:([0-9a-f-]{36})>/g)].map((m) => m[1]);
  assert.deepEqual(shownIds, sent);
});

test('a picked emote wins over another group with the same name', () => {
  const mine: Emote[] = [
    { id: POG, name: 'pog', group: 'lobby' },
    { id: LUL, name: 'pog', group: 'other' }
  ];
  assert.equal(emoteIdsByName(mine, new Map()).get('pog'), POG);
  assert.equal(emoteIdsByName(mine, new Map([['pog', LUL]])).get('pog'), LUL);
});

test('a caret inside an emote snaps to its edge', () => {
  const pieces = parseComposer('ab:pog:cd', ids);
  assert.equal(snapOffset(pieces, 2), 2);
  assert.equal(snapOffset(pieces, 4), 7);
  assert.equal(snapOffset(pieces, 4, 'start'), 2);
  assert.equal(snapOffset(pieces, 7), 7);
  assert.equal(snapOffset(pieces, 8), 8);
});

test('backspace after an emote and delete before one remove the whole emote', () => {
  const text = 'ab:pog:cd';
  const pieces = parseComposer(text, ids);
  assert.deepEqual(deleteAround(pieces, text, 7, true), { value: 'abcd', start: 2, end: 2 });
  assert.deepEqual(deleteAround(pieces, text, 2, false), { value: 'abcd', start: 2, end: 2 });
  assert.equal(deleteAround(pieces, text, 8, true), null);
  assert.equal(deleteAround(pieces, text, 1, false), null);
  assert.deepEqual(emoteEndingAt(pieces, 7), { start: 2, end: 7, name: 'pog', id: POG });
});

test('pasting text keeps to the length limit counted on the typed text', () => {
  assert.deepEqual(replaceText('hello', 5, 5, ' :pog:'), { value: 'hello :pog:', start: 11, end: 11 });
  assert.deepEqual(replaceText('hello', 1, 4, 'EY', 10), { value: 'hEYo', start: 3, end: 3 });
  assert.equal(replaceText('12345678', 8, 8, ':pog:', 10).value, '12345678:p');
  assert.equal(fitInsert('abc', 3, 3, '🎉🎉', 4), '');
  assert.equal(fitInsert('abc', 3, 3, '🎉🎉', 5), '🎉');
  assert.equal(replaceText('abc', 3, 1, 'x').value, 'ax');
});

test('pasted windows line ends become plain new lines', () => {
  assert.equal(plainPaste('a\r\nb\rc\nd'), 'a\nb\nc\nd');
});

test('the key changes when an emote is found or its id changes', () => {
  assert.notEqual(piecesKey(parseComposer(':pog:', ids)), piecesKey(parseComposer(':pog:', new Map())));
  assert.notEqual(piecesKey(parseComposer(':pog:', ids)), piecesKey(parseComposer(':pog:', new Map([['pog', LUL]]))));
  assert.equal(piecesKey(parseComposer('a :pog:', ids)), piecesKey(parseComposer('a :pog:', new Map(ids))));
});

test('quick typing undoes as one step and redo brings it back', () => {
  let h = emptyHistory();
  h = recordEdit(h, { value: '', start: 0, end: 0 }, 1000);
  h = recordEdit(h, { value: 'h', start: 1, end: 1 }, 1100);
  h = recordEdit(h, { value: 'hi', start: 2, end: 2 }, 1200);
  assert.equal(h.past.length, 1);
  h = recordEdit(h, { value: 'hi ', start: 3, end: 3 }, 5000);
  assert.equal(h.past.length, 2);
  const back = undoEdit(h, { value: 'hi :pog:', start: 8, end: 8 });
  assert.ok(back);
  assert.equal(back.snap.value, 'hi ');
  const again = undoEdit(back.history, back.snap);
  assert.ok(again);
  assert.equal(again.snap.value, '');
  assert.equal(undoEdit(again.history, again.snap), null);
  const fwd = redoEdit(again.history, again.snap);
  assert.ok(fwd);
  assert.equal(fwd.snap.value, 'hi ');
});

test('a forced edit like a paste is always its own undo step', () => {
  let h = recordEdit(emptyHistory(), { value: 'a', start: 1, end: 1 }, 1000);
  h = recordEdit(h, { value: 'ab', start: 2, end: 2 }, 1001, true);
  assert.deepEqual(
    h.past.map((s) => s.value),
    ['a', 'ab']
  );
});

test('emote sections put the current group first', () => {
  const mine: Emote[] = [
    { id: POG, name: 'pog', group: 'alpha' },
    { id: KEK, name: 'kek', group: 'beta' },
    { id: LUL, name: 'lul', group: 'alpha' }
  ];
  assert.deepEqual(
    emoteSections(mine, 'beta').map((s) => [s.group, s.emotes.map((e) => e.name)]),
    [
      ['beta', ['kek']],
      ['alpha', ['pog', 'lul']]
    ]
  );
  assert.deepEqual(
    emoteSections(mine, 'nowhere').map((s) => s.group),
    ['alpha', 'beta']
  );
  assert.deepEqual(emoteSections([], 'beta'), []);
});

test('arrow keys walk the emote grid row by row across sections', () => {
  const sizes = [7, 3];
  assert.equal(gridMove(sizes, 0, 'ArrowRight', 5), 1);
  assert.equal(gridMove(sizes, 0, 'ArrowLeft', 5), 0);
  assert.equal(gridMove(sizes, 1, 'ArrowDown', 5), 6);
  assert.equal(gridMove(sizes, 4, 'ArrowDown', 5), 6);
  assert.equal(gridMove(sizes, 6, 'ArrowDown', 5), 8);
  assert.equal(gridMove(sizes, 9, 'ArrowDown', 5), 9);
  assert.equal(gridMove(sizes, 9, 'ArrowUp', 5), 6);
  assert.equal(gridMove(sizes, 6, 'ArrowUp', 5), 1);
  assert.equal(gridMove(sizes, 0, 'ArrowUp', 5), 0);
  assert.equal(gridMove(sizes, 3, 'End', 5), 9);
  assert.equal(gridMove(sizes, 3, 'Home', 5), 0);
  assert.equal(gridMove([], 3, 'ArrowDown', 5), 0);
});
