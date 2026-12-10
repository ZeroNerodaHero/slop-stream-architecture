import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ed25519 } from '@noble/curves/ed25519.js';

import { blobAad, mimeFits, openBlob, safeColor, safeHttps, sealBlob } from '../src/infra/shield/blob.ts';
import { b64u, toHex, utf8 } from '../src/infra/shield/codec.ts';
import { fitBlobs, MAX_BLOBS, sendRoute } from '../src/infra/shield/dm-logic.ts';
import { embedCard, parseInner, textInner } from '../src/infra/shield/inner.ts';
import { digest } from '../src/infra/shield/primitives.ts';
import { type Claims, mkidOf, OLD_SECS, readToken, TOKEN_LABEL, verifyToken } from '../src/infra/shield/token.ts';

const ALICE = '11111111-1111-4111-8111-111111111111';
const BOB = '22222222-2222-4222-8222-222222222222';
const CAROL = '33333333-3333-4333-8333-333333333333';
const PLACE = `dm:${ALICE}:${BOB}`;
const NOW = 1767225600;

const seed = new Uint8Array(32).fill(7);
const pk = ed25519.getPublicKey(seed);
const KEYS = [{ mkid: mkidOf(pk), ed25519: b64u.encode(pk) }];

const plain = utf8('a picture, honest');
const SHA = toHex(digest(plain));

function claims(over: Partial<Claims> = {}): Claims {
  return {
    v: 1,
    tid: b64u.encode(new Uint8Array(16).fill(3)),
    kind: 'image',
    sha256: SHA,
    mime: 'image/webp',
    bytes: plain.length,
    place: PLACE,
    uploader: ALICE,
    nsfw: false,
    graphic: false,
    checked: true,
    iat: NOW,
    mkid: mkidOf(pk),
    ...over
  };
}

function sign(c: Claims, key = seed): string {
  const body = b64u.encode(utf8(JSON.stringify(c)));
  const sig = ed25519.sign(utf8(`${TOKEN_LABEL}\0${body}`), key);
  return `${body}.${b64u.encode(sig)}`;
}

const want = { place: PLACE, uploader: ALICE, sha256: SHA, bytes: plain.length, mime: 'image/webp', kind: 'image' as const };

test('a good token verifies and carries its flags', () => {
  const v = verifyToken(sign(claims({ nsfw: true })), KEYS, want, NOW);
  assert.equal(v.ok, true);
  assert.ok(v.ok && v.claims.nsfw && !v.old);
});

test('a token for another place, uploader or sha is refused', () => {
  const token = sign(claims());
  assert.deepEqual(verifyToken(token, KEYS, { ...want, place: `dm:${ALICE}:${CAROL}` }, NOW), { ok: false, why: 'wrong place' });
  assert.deepEqual(verifyToken(token, KEYS, { ...want, uploader: BOB }, NOW), { ok: false, why: 'wrong uploader' });
  assert.deepEqual(verifyToken(token, KEYS, { ...want, sha256: '0'.repeat(64) }, NOW), { ok: false, why: 'wrong sha' });
  assert.deepEqual(verifyToken(token, KEYS, { ...want, bytes: 1 }, NOW), { ok: false, why: 'wrong size' });
  assert.deepEqual(verifyToken(token, KEYS, { ...want, mime: 'image/png' }, NOW), { ok: false, why: 'wrong mime' });
  assert.deepEqual(verifyToken(token, KEYS, { ...want, kind: 'preview' }, NOW), { ok: false, why: 'wrong kind' });
});

test('an unknown mkid or a key that does not hash to it is refused', () => {
  const token = sign(claims());
  assert.deepEqual(verifyToken(token, [], want, NOW), { ok: false, why: 'unknown key' });
  const other = ed25519.getPublicKey(new Uint8Array(32).fill(9));
  assert.deepEqual(verifyToken(token, [{ mkid: mkidOf(pk), ed25519: b64u.encode(other) }], want, NOW), { ok: false, why: 'unknown key' });
  assert.equal(verifyToken(token, [{ mkid: mkidOf(pk), ed25519: b64u.encode(pk) }], want, NOW).ok, true);
  const legacy = [{ mkid: mkidOf(pk), pk: b64u.encode(pk) }] as unknown as typeof KEYS;
  assert.deepEqual(verifyToken(token, legacy, want, NOW), { ok: false, why: 'unknown key' });
});

test('a token signed by another key or with changed claims is refused', () => {
  assert.deepEqual(verifyToken(sign(claims(), new Uint8Array(32).fill(9)), KEYS, want, NOW), { ok: false, why: 'bad signature' });
  const [, sig] = sign(claims()).split('.');
  const swapped = `${b64u.encode(utf8(JSON.stringify(claims({ uploader: BOB }))))}.${sig}`;
  assert.deepEqual(verifyToken(swapped, KEYS, { ...want, uploader: BOB }, NOW), { ok: false, why: 'bad signature' });
  assert.deepEqual(verifyToken('nope', KEYS, want, NOW), { ok: false, why: 'bad token' });
});

test('an old iat only warns', () => {
  const v = verifyToken(sign(claims()), KEYS, want, NOW + OLD_SECS + 1);
  assert.ok(v.ok && v.old);
});

test('the token claims are read strictly', () => {
  assert.equal(readToken(sign({ ...claims(), mime: 'text/html' } as Claims)), null);
  assert.equal(readToken(sign({ ...claims(), uploader: 'x' } as Claims)), null);
  assert.equal(readToken(sign({ ...claims(), v: 2 } as unknown as Claims)), null);
  assert.ok(readToken(sign(claims())));
});

test('a blob opens with its own id and kind only', async () => {
  const id = crypto.randomUUID();
  const sealed = await sealBlob(id, 'image', plain);
  assert.equal(sealed.ct.length, plain.length + 16);
  assert.equal(sealed.sha256, SHA);
  const ref = { id, key: b64u.encode(sealed.key), iv: b64u.encode(sealed.iv) };
  assert.deepEqual(await openBlob(ref, 'image', sealed.ct), plain);
  await assert.rejects(openBlob(ref, 'preview', sealed.ct));
  await assert.rejects(openBlob({ ...ref, id: crypto.randomUUID() }, 'image', sealed.ct));
  const flipped = Uint8Array.from(sealed.ct);
  flipped[2] ^= 1;
  await assert.rejects(openBlob(ref, 'image', flipped));
  assert.notDeepEqual(blobAad(id, 'image'), blobAad(id, 'poster'));
});

test('every seal takes a fresh key and iv', async () => {
  const id = crypto.randomUUID();
  const a = await sealBlob(id, 'audio', plain);
  const b = await sealBlob(id, 'audio', plain);
  assert.notDeepEqual(a.key, b.key);
  assert.notDeepEqual(a.iv, b.iv);
});

test('mimes come from an allowlist per kind', () => {
  assert.ok(mimeFits('image', 'image/webp'));
  assert.ok(mimeFits('video', 'video/mp4'));
  assert.ok(mimeFits('audio', 'audio/ogg'));
  assert.ok(!mimeFits('image', 'image/svg+xml'));
  assert.ok(!mimeFits('image', 'text/html'));
  assert.ok(!mimeFits('video', 'image/webp'));
  assert.ok(!mimeFits('audio', 'video/webm'));
});

test('card links must be https and colors a hex', () => {
  assert.equal(safeHttps('https://example.com/a'), 'https://example.com/a');
  assert.equal(safeHttps('http://example.com/'), null);
  assert.equal(safeHttps('javascript:alert(1)'), null);
  assert.equal(safeHttps('data:text/html,<img onerror=alert(1)>'), null);
  assert.equal(safeColor('#a1b2c3'), '#a1b2c3');
  assert.equal(safeColor('red;background:url(x)'), undefined);
  assert.equal(embedCard({ url: 'javascript:alert(1)', title: 'x' }), null);
  assert.equal(embedCard({ url: 'http://example.com', title: 'x' }), null);
  assert.deepEqual(embedCard({ url: 'https://example.com', title: '<img onerror=alert(1)>', color: 'red' }), { url: 'https://example.com/', title: '<img onerror=alert(1)>' });
  const inner = parseInner({ ...textInner('hi'), embed: { url: 'javascript:alert(1)', title: 'x' } });
  assert.equal(inner?.embed, null);
});

test('a ref with a mime off the list is dropped', () => {
  const ref = { id: crypto.randomUUID(), key: b64u.encode(new Uint8Array(32)), iv: b64u.encode(new Uint8Array(12)), sha256: SHA, mime: 'image/svg+xml', bytes: 3, token: 'x.y' };
  assert.equal(parseInner({ ...textInner(''), images: [ref] }), null);
  assert.ok(parseInner({ ...textInner(''), images: [{ ...ref, mime: 'image/webp' }] }));
});

test('media goes sealed when media is on and refuses when off', () => {
  assert.equal(sendRoute(true, true, true), 'sealed');
  assert.equal(sendRoute(true, true, false), 'refuse');
  assert.equal(sendRoute(false, true, true), 'plain');
});

test('a message holds at most fourteen blobs and the preview goes first', () => {
  assert.equal(MAX_BLOBS, 14);
  assert.deepEqual(fitBlobs({ images: 10, video: true, poster: true, audio: true, preview: true }), { preview: true });
  assert.deepEqual(fitBlobs({ images: 10, video: true, poster: true, audio: true, preview: true }, 13), { preview: false });
  assert.deepEqual(fitBlobs({ images: 0, video: true, poster: true, audio: true, preview: true }), { preview: true });
  assert.equal(fitBlobs({ images: 12, video: true, poster: true, audio: true, preview: false }), null);
});
