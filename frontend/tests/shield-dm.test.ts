import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createElement } from 'react';
import { renderToString } from 'react-dom/server';

import {
  isMyPlaintext,
  keysChangedOf,
  mentionsOf,
  newSeenBook,
  noticeWords,
  PLACEHOLDER,
  plainHere,
  rawSealed,
  seenAdd,
  seenCheck,
  seenPairs,
  sendRoute,
  unencryptedIds,
  withoutLines
} from '../src/infra/shield/dm-logic.ts';
import { openDm, sealDm } from '../src/infra/shield/envelope.ts';
import { controlInner, parseInner, textInner } from '../src/infra/shield/inner.ts';
import { derive, publicOf } from '../src/infra/shield/keys.ts';
import { newPhrase } from '../src/infra/shield/phrase.ts';
import { rawSigner } from '../src/infra/shield/primitives.ts';
import { matchesLocal, parseLocalSearch, searchLocal } from '../src/infra/shield/search.ts';
import { redactShield } from '../src/infra/report.ts';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const make = (id: string) => {
  const keys = derive(newPhrase(), id);
  return { signer: rawSigner(keys, id), pub: publicOf(keys, id, Date.now()) };
};
const alice = make(A);
const bob = make(B);
const ctx = (rowFrom: string) => ({
  me: bob.signer,
  thread: [A, B] as [string, string],
  rowFrom,
  senderKey: async (kid: string) => (kid === Buffer.from(alice.pub.kid).toString('base64url') ? alice.pub : null)
});

test('U-10: the same mid twice is a replay, and a row id that comes back with another mid is a swap', () => {
  const book = newSeenBook();
  assert.equal(seenCheck(book, 'mid-1', 10), 'new');
  seenAdd(book, 'mid-1', 10);
  assert.equal(seenCheck(book, 'mid-1', 10), 'same', 'the same row shown again is fine');
  assert.equal(seenCheck(book, 'mid-1', 11), 'replay', 'a second row with an old mid is refused');
  assert.equal(seenCheck(book, 'mid-2', 10), 'swapped', 'row 10 with a new mid is a server substitution');
  assert.equal(seenCheck(book, 'mid-2', 12), 'new');
  const back = newSeenBook(seenPairs(book));
  assert.equal(seenCheck(back, 'mid-1', 11), 'replay', 'the book survives a reload');
});

test('U-10: the seen book keeps only the newest mids', () => {
  const book = newSeenBook();
  for (let i = 0; i < 12; i++) seenAdd(book, `m${i}`, i, 10);
  assert.equal(book.order.length, 10);
  assert.equal(seenCheck(book, 'm0', 99), 'new');
  assert.equal(seenCheck(book, 'm11', 99), 'replay');
});

test('U-10: a replayed envelope opens, so the seen book is what refuses it', async () => {
  const { wire } = await sealDm(alice.signer, bob.pub, textInner('once'));
  const first = await openDm(wire, ctx(A));
  const again = await openDm(structuredClone(wire), ctx(A));
  assert.equal(first.state, 'ok');
  assert.equal(again.state, 'ok');
  const book = newSeenBook();
  if (first.state !== 'ok' || again.state !== 'ok') return;
  assert.equal(seenCheck(book, first.mid, 1), 'new');
  seenAdd(book, first.mid, 1);
  assert.equal(seenCheck(book, again.mid, 2), 'replay');
});

test('a thread with the shield on never sends plaintext', () => {
  assert.equal(sendRoute(true, false), 'sealed');
  assert.equal(sendRoute(true, true), 'refuse', 'media waits for phase 3, it never goes plain');
  assert.equal(sendRoute(false, false), 'plain');
  assert.equal(sendRoute(false, true), 'plain');
});

test('a device without keys sends text unsealed, never media', () => {
  assert.equal(sendRoute(true, false, true, false), 'unsealed');
  assert.equal(sendRoute(true, true, true, false), 'refuse');
  assert.equal(sendRoute(false, false, false, false), 'plain');
  assert.equal(sendRoute(true, false, true, true), 'sealed');
  for (const state of ['locked', 'off', 'unsupported']) assert.equal(plainHere(state), true, state);
  for (const state of ['ready', 'hidden']) assert.equal(plainHere(state), false, `${state} never downgrades to plaintext`);
});

test('a locked device shows the stored ciphertext as is', () => {
  assert.equal(rawSealed({ v: 1, t: 'dm', ct: 'q83vEjRWeJA' }), 'q83vEjRWeJA');
  assert.equal(rawSealed({ v: 1, t: 'dm' }), '{"v":1,"t":"dm"}');
  assert.equal(rawSealed(null), '');
  assert.equal(rawSealed('x'), '');
});

test('a resend is a fresh seal: new mid, iv and ciphertext', async () => {
  const inner = textInner('again');
  const one = (await sealDm(alice.signer, bob.pub, inner)).wire;
  const two = (await sealDm(alice.signer, bob.pub, inner)).wire;
  assert.notEqual(one.mid, two.mid);
  assert.notEqual(one.iv, two.iv);
  assert.notEqual(one.epk, two.epk);
  assert.notEqual(one.ct, two.ct);
});

test('U-15: decrypted text renders as text, never as markup', async () => {
  const evil = '<img src=x onerror=alert(1)><script>alert(2)</script> javascript:alert(3)';
  const { wire } = await sealDm(alice.signer, bob.pub, textInner(evil, { embed: { url: 'javascript:alert(1)' } }));
  const opened = await openDm(wire, ctx(A));
  assert.equal(opened.state, 'ok');
  if (opened.state !== 'ok') return;
  assert.equal(opened.inner.text, evil);
  assert.equal(opened.inner.embed, null, 'a javascript: card is dropped');
  const html = renderToString(createElement('span', { className: 'whitespace-pre-wrap' }, opened.inner.text));
  assert.ok(!html.includes('<img'), html);
  assert.ok(!html.includes('<script'), html);
  assert.ok(html.includes('&lt;img'), html);
  assert.equal(parseInner({ ...textInner('x'), embed: { url: 'https://ok.example/a', color: 'red;background:url(x)' } })?.embed?.color, undefined);
});

test('control envelopes carry the flip and who made it is the row sender', async () => {
  const { wire } = await sealDm(alice.signer, bob.pub, controlInner('on'));
  const opened = await openDm(wire, ctx(A));
  assert.equal(opened.state, 'ok');
  if (opened.state === 'ok') assert.deepEqual(opened.inner.control, { shield: 'on' });
  assert.equal((await openDm(wire, ctx(B))).state, 'bad', 'a row claiming bob sent it fails');
  assert.equal(noticeWords('shield_on', 'alice', 'bob'), 'alice turned on private messages');
  assert.equal(noticeWords('shield_off', 'bob', 'bob'), 'you turned off private messages');
  assert.equal(noticeWords('shield_nudge', 'alice', 'bob'), 'alice wants to chat privately');
});

test('a plaintext line inside a shield-on window is flagged', () => {
  const lines = [
    { id: 1 },
    { id: 2, notice: 'shield_on' as const, sealed: {} },
    { id: 3, sealed: {} },
    { id: 4 },
    { id: 5, kind: 'mascot' },
    { id: 6, call: {} },
    { id: 7, notice: 'shield_off' as const, sealed: {} },
    { id: 8 }
  ];
  assert.deepEqual([...unencryptedIds(lines, false)], [4]);
  assert.deepEqual([...unencryptedIds([{ id: 9 }, { id: 10, sealed: {} }], true)], [9], 'no flip on the page: the thread state counts');
  assert.deepEqual([...unencryptedIds([{ id: 9 }, { id: 10, notice: 'shield_off' as const }], false)], [9], 'before an off, it was on');
});

test('placeholders are short, lowercase and locked', () => {
  for (const words of Object.values(PLACEHOLDER)) {
    assert.ok(words.startsWith('🔒 '));
    assert.equal(words, words.toLowerCase());
    assert.ok(words.split(' ').length - 1 <= 8, words);
  }
});

test('mentions come from the typed text', () => {
  assert.deepEqual(mentionsOf('hi @Bob and @carol, also mail@example.com @bob'), ['bob', 'carol']);
});

test('a keys changed answer is read off the 409 body', () => {
  assert.deepEqual(keysChangedOf({ error: 'keys changed', keys: { me: { kid: 'a' }, them: null } }), { me: { kid: 'a' }, them: null });
  assert.equal(keysChangedOf({ error: 'already sent' }), null);
  assert.equal(keysChangedOf(null), null);
});

test('error reports never carry shield fields', () => {
  const text = JSON.stringify({ sealed: { ct: 'x' }, env: 1, text: 'secret', key: 'k', phrase: 'abandon', ok: 'kept', nested: { Text: 'hidden' } }, redactShield);
  assert.ok(!text.includes('secret') && !text.includes('abandon') && !text.includes('hidden') && !text.includes('"ct"'), text);
  assert.ok(text.includes('kept'));
});

test('U-17: local search speaks the server grammar', () => {
  const entries = [
    { id: 1, from: 'alice', at: Date.UTC(2026, 9, 28, 12), text: 'hello world', images: 0, video: false },
    { id: 2, from: 'bob', at: Date.UTC(2026, 9, 29, 12), text: 'look https://youtu.be/abc', images: 0, video: false },
    { id: 3, from: 'bob', at: Date.UTC(2026, 9, 30, 12), text: 'a picture', images: 2, video: false },
    { id: 4, from: 'alice', at: Date.UTC(2026, 9, 31, 12), text: 'world hello again', images: 0, video: false },
    { id: 5, from: 'alice', at: Date.UTC(2026, 10, 1, 12), text: 'see www.example.com', images: 0, video: false }
  ];
  const find = (q: string) => {
    const parsed = parseLocalSearch(q);
    assert.ok('search' in parsed, `${q}: ${'error' in parsed ? parsed.error : ''}`);
    return searchLocal(entries, parsed.search).map((e) => e.id);
  };
  assert.deepEqual(find('hello'), [4, 1], 'newest first');
  assert.deepEqual(find('HELLO world'), [4, 1], 'words in any order, any case');
  assert.deepEqual(find('"hello world"'), [1], 'a phrase keeps its order');
  assert.deepEqual(find('"world hello" again'), [4]);
  assert.deepEqual(find('from:bob'), [3, 2]);
  assert.deepEqual(find('from:Alice hello'), [4, 1]);
  assert.deepEqual(find('has:image'), [3]);
  assert.deepEqual(find('has:picture'), [3]);
  assert.deepEqual(find('has:link'), [5, 2]);
  assert.deepEqual(find('has:video'), [2]);
  assert.deepEqual(find('before:2026-10-30'), [2, 1]);
  assert.deepEqual(find('after:2026-10-30'), [5, 4], 'after a day is from the next day on');
  assert.deepEqual(find('after:2026-10-28 before:2026-10-31'), [3, 2]);
  assert.deepEqual(find('hell'), [], 'whole words only');
  const want = (q: string) => {
    const parsed = parseLocalSearch(q);
    return 'error' in parsed ? parsed.error : '';
  };
  assert.equal(want(''), 'say what to look for');
  assert.equal(want('has:gif'), 'has: wants image, link or video');
  assert.equal(want('from:'), 'from: wants a name, like from:bob');
  assert.equal(want('before:yesterday'), 'before: wants a day, like before:2026-10-30');
  assert.equal(want('after:2026-13-01'), 'after: wants a day, like after:2026-10-30');
  assert.equal(want('before:1969-12-31'), 'before: wants a day, like before:2026-10-30');
  assert.equal(want('in:general'), "channel: is for a group's chat");
  assert.equal(want('x'.repeat(201)), 'too long');
  const parsed = parseLocalSearch('from:bob');
  assert.ok('search' in parsed && !matchesLocal({ id: 9, from: 'alice', at: 0, text: '', images: 0, video: false }, parsed.search));
});

test('deleting my old plaintext takes only my plaintext lines and marks replies gone', () => {
  const lines = [
    { id: 1, from: 'me', text: 'old' },
    { id: 2, from: 'bob', text: 'theirs', reply: { id: 1 } },
    { id: 3, from: 'me', text: '', sealed: {} },
    { id: 4, from: 'me', text: '', notice: 'shield_on' as const, sealed: {} },
    { id: 5, from: 'me', text: '', call: { state: 'ended' } },
    { id: 6, from: 'me', text: 'hi', kind: 'mascot' },
    { id: 7, from: 'bob', text: 'quote', reply: { id: 3 } }
  ];
  const mine = new Set(lines.filter((l) => isMyPlaintext(l, 'me')).map((l) => l.id));
  assert.deepEqual([...mine], [1, 6], 'the server rule: mine, not sealed, not a notice, not a call');
  const left = withoutLines(lines, mine);
  assert.deepEqual(
    left.map((l) => l.id),
    [2, 3, 4, 5, 7]
  );
  assert.deepEqual(left[0]!.reply, { id: 1, gone: true });
  assert.equal(left[4], lines[6], 'untouched lines keep their identity');
  assert.equal(withoutLines(left, new Set([1])).length, left.length, 'a repeated frame changes nothing');
});
