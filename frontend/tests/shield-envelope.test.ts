import assert from 'node:assert/strict';
import { test } from 'node:test';

import { b64u } from '../src/infra/shield/codec.ts';
import { type DmWire, openDm, openGroup, sealDm, sealGroup } from '../src/infra/shield/envelope.ts';
import { createEpoch, membersHash, verifyEpoch, walkChain } from '../src/infra/shield/group-keys.ts';
import { parseInner, textInner } from '../src/infra/shield/inner.ts';
import { derive, type PublicKey, publicOf } from '../src/infra/shield/keys.ts';
import { newPhrase, validate } from '../src/infra/shield/phrase.ts';
import { rawSigner } from '../src/infra/shield/primitives.ts';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const C = '33333333-3333-4333-8333-333333333333';
const make = (id: string) => {
  const keys = derive(newPhrase(), id);
  return { signer: rawSigner(keys, id), pub: publicOf(keys, id, Date.now()) };
};
const alice = make(A);
const bob = make(B);
const carol = make(C);
const all: PublicKey[] = [alice.pub, bob.pub, carol.pub];
const keyById = async (kid: string) => all.find((k) => b64u.encode(k.kid) === kid) ?? null;
const asBob = (wire: unknown, rowFrom = A) => openDm(wire, { me: bob.signer, thread: [A, B], rowFrom, senderKey: keyById });

const flip = (s: string) => {
  const b = b64u.decode(s);
  b[b.length - 1] = (b[b.length - 1] ?? 0) ^ 1;
  return b64u.encode(b);
};

test('a new phrase is 12 valid words', () => {
  const p = newPhrase();
  assert.equal(p.split(' ').length, 12);
  assert.ok(validate(p));
});

test('tampered ciphertext, signature, timestamp or mid never decrypts', async () => {
  const { wire } = await sealDm(alice.signer, bob.pub, textInner('secret'));
  assert.equal((await asBob(wire)).state, 'ok');
  for (const field of ['ct', 'sig', 'mid', 'iv', 'epk'] as const) assert.equal((await asBob({ ...wire, [field]: flip(wire[field]) })).state, 'bad', field);
  assert.equal((await asBob({ ...wire, ts: wire.ts + 1 })).state, 'bad');
  assert.equal((await asBob({ ...wire, keys: [wire.keys[0], { ...wire.keys[1]!, w: flip(wire.keys[1]!.w) }] })).state === 'ok', false);
});

test('a copy into another thread or under another sender is refused', async () => {
  const { wire } = await sealDm(alice.signer, bob.pub, textInner('hi'));
  assert.equal((await asBob(wire, B)).state, 'bad');
  const other = await openDm(wire, { me: bob.signer, thread: [B, C], rowFrom: A, senderKey: keyById });
  assert.equal(other.state, 'bad');
  assert.equal((await asBob({ ...wire, from: C })).state, 'bad');
});

test('the schema is strict and a newer version asks for an update', async () => {
  const { wire } = await sealDm(alice.signer, bob.pub, textInner('hi'));
  assert.equal((await asBob({ ...wire, extra: 1 })).state, 'bad');
  assert.equal((await asBob({ ...wire, keys: [...wire.keys, wire.keys[0]] })).state, 'bad');
  assert.equal((await asBob({ ...wire, keys: [wire.keys[1], wire.keys[0]] })).state, 'bad');
  assert.equal((await asBob({ ...wire, v: 2 })).state, 'update');
  assert.equal((await asBob(null)).state, 'bad');
});

test('only the two people in the thread can open it', async () => {
  const { wire } = await sealDm(alice.signer, bob.pub, textInner('hi'));
  const asCarol = await openDm(wire, { me: carol.signer, thread: [A, B], rowFrom: A, senderKey: keyById });
  assert.equal(asCarol.state, 'nokey');
  const mine = await openDm(wire, { me: alice.signer, thread: [A, B], rowFrom: A, senderKey: keyById });
  assert.equal(mine.state, 'ok');
});

test('a key that is not the sender’s current key is refused', async () => {
  const { wire } = await sealDm(alice.signer, bob.pub, textInner('hi'));
  const swapped: DmWire = { ...wire, skid: b64u.encode(carol.pub.kid) };
  assert.equal((await asBob(swapped)).state, 'bad');
});

test('html in a message stays a plain string', async () => {
  const payload = '<img src=x onerror=alert(1)>';
  const { wire } = await sealDm(alice.signer, bob.pub, textInner(payload));
  const opened = await asBob(wire);
  assert.equal(opened.state, 'ok');
  if (opened.state === 'ok') assert.equal(opened.inner.text, payload);
});

test('an embed card must be https with a plain hex color', () => {
  const base = textInner('x');
  assert.equal(parseInner({ ...base, embed: { url: 'javascript:alert(1)' } })?.embed, null);
  assert.equal(parseInner({ ...base, embed: { url: 'https://a.example/', color: 'red;x' } })?.embed?.color, undefined);
  assert.equal(parseInner({ ...base, images: [{ id: 'nope' }] }), null);
});

test('epochs chain back, verify, and refuse a wrong member list', async () => {
  const sid = '44444444-4444-4444-8444-444444444444';
  const one = await createEpoch(alice.signer, sid, 1, 'create', [A, B, C], null);
  const two = await createEpoch(alice.signer, sid, 2, 'remove', [A, B], one.K);
  assert.ok(verifyEpoch(two.epoch, alice.pub, [A, B]));
  assert.ok(!verifyEpoch(two.epoch, alice.pub, [A, B, C]));
  assert.ok(!verifyEpoch({ ...two.epoch, membersHash: membersHash([A]) }, alice.pub, null));
  const keys = await walkChain(two.K, [one.epoch, two.epoch], 2);
  assert.ok(keys);
  assert.deepEqual(keys.get(1), one.K);
  const cid = '55555555-5555-4555-8555-555555555555';
  const sealed = await sealGroup(alice.signer, { sid, cid, epoch: 2, K: two.K }, textInner('group hi'));
  const ctx = { sid, cid, rowFrom: A, senderKey: keyById, epochKey: async (n: number) => keys.get(n) ?? null };
  assert.equal((await openGroup(sealed.wire, ctx)).state, 'ok');
  assert.equal((await openGroup(sealed.wire, { ...ctx, cid: sid })).state, 'bad');
  assert.equal((await openGroup(sealed.wire, { ...ctx, epochKey: async () => null })).state, 'nokey');
});
