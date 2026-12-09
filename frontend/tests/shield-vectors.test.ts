import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { entropyToMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';

import { b64u, fromHex, pad, toHex, unpad } from '../src/infra/shield/codec.ts';
import { openDm, sealDm, sealGroup } from '../src/infra/shield/envelope.ts';
import { chainBack, chainPrev, epochCommit, openWrap, wrapTo } from '../src/infra/shield/group-keys.ts';
import { textInner } from '../src/infra/shield/inner.ts';
import { bindingSig, derive, publicOf, verifyBinding } from '../src/infra/shield/keys.ts';
import { digest, rawSigner } from '../src/infra/shield/primitives.ts';
import { safetyCode } from '../src/infra/shield/safety-code.ts';

const V = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'shield-vectors.json'), 'utf8'));
const CREATED = 1767225600000;
const people = {
  alice: { ...V.alice, keys: derive(V.alice.phrase, V.alice.uuid) },
  bob: { ...V.bob, keys: derive(V.bob.phrase, V.bob.uuid) }
};

test('the vector phrases come from fixed entropy', () => {
  assert.equal(entropyToMnemonic(new Uint8Array(16).fill(0x00), wordlist), V.alice.phrase);
  assert.equal(entropyToMnemonic(new Uint8Array(16).fill(0x7f), wordlist), V.bob.phrase);
});

for (const name of ['alice', 'bob'] as const) {
  test(`${name}: derivation matches the vectors byte for byte`, () => {
    const p = people[name];
    const v = V[name];
    assert.equal(toHex(p.keys.seed), v.seed_hex);
    assert.equal(toHex(p.keys.xsk), v.x25519_sk_hex);
    assert.equal(b64u.encode(p.keys.xpk), v.x25519_pk_b64u);
    assert.equal(toHex(p.keys.edSeed), v.ed25519_seed_hex);
    assert.equal(b64u.encode(p.keys.edpk), v.ed25519_pk_b64u);
    assert.equal(b64u.encode(p.keys.kid), v.kid_b64u);
    assert.equal(toHex(p.keys.cacheKey), v.local_cache_key_hex);
    assert.equal(b64u.encode(bindingSig(p.keys, v.uuid, CREATED)), v.binding_sig_b64u_created_1767225600000);
    assert.ok(verifyBinding(publicOf(p.keys, v.uuid, CREATED)));
  });
}

test('the same phrase on another account gives unlinkable keys', () => {
  const other = derive(V.alice.phrase, '33333333-3333-4333-8333-333333333333');
  assert.equal(b64u.encode(other.xpk), V.same_phrase_other_account_x25519_pk_b64u);
});

test('a phrase is normalized before it is used', () => {
  const messy = `  ${V.alice.phrase.toUpperCase().split(' ').join('   ')} `;
  assert.equal(b64u.encode(derive(messy, V.alice.uuid).kid), V.alice.kid_b64u);
  assert.throws(() => derive(V.alice.phrase.replace(/\S+$/, 'zoo'), V.alice.uuid));
});

const alice = rawSigner(people.alice.keys, V.alice.uuid);
const bob = rawSigner(people.bob.keys, V.bob.uuid);
const alicePub = publicOf(people.alice.keys, V.alice.uuid, CREATED);
const bobPub = publicOf(people.bob.keys, V.bob.uuid, CREATED);
const keyById = async (kid: string) => [alicePub, bobPub].find((k) => b64u.encode(k.kid) === kid) ?? null;

test('the dm envelope matches the vector exactly', async () => {
  const i = V.dm_envelope.inputs;
  const { wire, header } = await sealDm(alice, bobPub, i.inner, {
    mid: fromHex(i.mid),
    ts: i.ts,
    ephSk: fromHex(i.eph_sk_hex),
    cek: fromHex(i.cek_hex),
    iv: fromHex(i.iv_hex)
  });
  assert.equal(toHex(digest(header)), V.dm_envelope.header_sha256_hex);
  assert.deepEqual(wire, V.dm_envelope.wire);
});

test('bob and alice both open the vector envelope', async () => {
  for (const me of [bob, alice]) {
    const opened = await openDm(V.dm_envelope.wire, { me, thread: [V.alice.uuid, V.bob.uuid], rowFrom: V.alice.uuid, senderKey: keyById });
    assert.equal(opened.state, 'ok');
    if (opened.state === 'ok') assert.equal(opened.inner.text, 'hi bob 👋');
  }
});

test('group keys, chain, wrap and message match the vector', async () => {
  const g = V.group;
  const K1 = fromHex(g.K1_hex);
  const K2 = fromHex(g.K2_hex);
  assert.equal(b64u.encode(epochCommit(K1, g.shield_id, 1)), g.commit1_b64u);
  assert.equal(b64u.encode(epochCommit(K2, g.shield_id, 2)), g.commit2_b64u);
  const prev = await chainPrev(K2, K1, g.shield_id, 2);
  assert.equal(b64u.encode(prev), g.prev2_b64u);
  assert.equal(toHex(await chainBack(K2, prev, g.shield_id, 2)), g.K1_hex);
  const wrap = await wrapTo(alice, bobPub, g.shield_id, 2, K2, fromHex(g.wrap_to_bob_epoch2.eph_sk_hex));
  assert.equal(b64u.encode(wrap.epk), g.wrap_to_bob_epoch2.epk_b64u);
  assert.equal(b64u.encode(wrap.w), g.wrap_to_bob_epoch2.w_b64u);
  const opened = await openWrap(bob, wrap, alicePub);
  assert.ok(opened);
  assert.equal(toHex(opened), g.K2_hex);
  const m = g.message;
  const sealed = await sealGroup(alice, { sid: g.shield_id, cid: g.channel_uid, epoch: 2, K: K2 }, { ...V.dm_envelope.inputs.inner, text: 'hello group' }, {
    mid: fromHex(m.mid),
    ts: m.ts,
    iv: fromHex(m.iv_hex)
  });
  assert.equal(toHex(digest(sealed.header)), m.header_sha256_hex);
  assert.equal(toHex(sealed.msgKey), m.msg_key_hex);
  assert.equal(sealed.wire.ct, m.ct_b64u);
  assert.equal(sealed.wire.sig, m.sig_b64u);
});

test('padding buckets match the vector', () => {
  const p = V.padding;
  assert.equal(pad(new Uint8Array(0)).length, p.len_0);
  assert.equal(pad(new Uint8Array(255)).length, p.len_255);
  assert.equal(pad(new Uint8Array(256)).length, p.len_256);
  assert.equal(pad(new Uint8Array(4095)).length, p.len_4095);
  assert.equal(pad(new Uint8Array(4096)).length, p.len_4096);
  const body = new TextEncoder().encode('abc');
  assert.deepEqual(unpad(pad(body)), body);
});

test('the safety code matches the vector and is the same from both sides', () => {
  const a = { userId: V.alice.uuid, ed25519: alicePub.ed25519, x25519: alicePub.x25519 };
  const b = { userId: V.bob.uuid, ed25519: bobPub.ed25519, x25519: bobPub.x25519 };
  const ab = safetyCode(a, b);
  const ba = safetyCode(b, a);
  assert.equal(ab.emoji.join(''), V.safety_code_alice_bob.emoji);
  assert.equal(ab.numeric, V.safety_code_alice_bob.numeric);
  assert.deepEqual(ab, ba);
});

test('a fresh seal never reuses a content key or iv', async () => {
  const one = await sealDm(alice, bobPub, textInner('same'));
  const two = await sealDm(alice, bobPub, textInner('same'));
  assert.notEqual(one.wire.iv, two.wire.iv);
  assert.notEqual(one.wire.mid, two.wire.mid);
  assert.notEqual(one.wire.epk, two.wire.epk);
  assert.notDeepEqual(one.wire.keys, two.wire.keys);
  assert.notEqual(one.wire.ct, two.wire.ct);
});
