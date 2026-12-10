import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { b64u, fromHex, toHex } from '../src/infra/shield/codec.ts';
import { openGroup, sealGroup } from '../src/infra/shield/envelope.ts';
import { type Checked, checkGroup, epochOf, epochWire, type GroupCheck, wrapOf, wrapWire } from '../src/infra/shield/group-check.ts';
import { chainBack, createEpoch, type Epoch, epochCommit, keyMatches, openWrap, verifyEpoch, wrapTo } from '../src/infra/shield/group-keys.ts';
import { derive, publicOf } from '../src/infra/shield/keys.ts';
import { rawSigner } from '../src/infra/shield/primitives.ts';

const V = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'shield-vectors.json'), 'utf8'));
const G = V.group;
const CREATED = 1767225600000;
const aliceKeys = derive(V.alice.phrase, V.alice.uuid);
const bobKeys = derive(V.bob.phrase, V.bob.uuid);
const alice = rawSigner(aliceKeys, V.alice.uuid);
const bob = rawSigner(bobKeys, V.bob.uuid);
const alicePub = publicOf(aliceKeys, V.alice.uuid, CREATED);
const bobPub = publicOf(bobKeys, V.bob.uuid, CREATED);
const K1 = fromHex(G.K1_hex);
const K2 = fromHex(G.K2_hex);
const SID = G.shield_id;
const members = [V.alice.uuid, V.bob.uuid];

async function chain() {
  const one = await createEpoch(alice, SID, 1, 'create', members, null, K1);
  const two = await createEpoch(alice, SID, 2, 'remove', members, K1, K2);
  return [one.epoch, two.epoch] as const;
}

function check(epochs: readonly Epoch[], over: Partial<GroupCheck> = {}): Promise<Checked> {
  return checkGroup({
    shieldId: SID,
    epochs: [...epochs],
    opened: new Map([[2, K2]]),
    creatorKey: (e) => (e.creator === V.alice.uuid ? alicePub : null),
    members,
    roster: members,
    ...over
  });
}

test('U-11: K1 and K2 commits match the vectors', () => {
  assert.equal(b64u.encode(epochCommit(K1, SID, 1)), G.commit1_b64u);
  assert.equal(b64u.encode(epochCommit(K2, SID, 2)), G.commit2_b64u);
});

test('U-11: prev2 recovers K1', async () => {
  assert.equal(toHex(await chainBack(K2, b64u.decode(G.prev2_b64u), SID, 2)), G.K1_hex);
  const [, two] = await chain();
  assert.equal(b64u.encode(two.prev!), G.prev2_b64u);
});

test('U-11: the wrap to bob opens to K2', async () => {
  const wrap = await wrapTo(alice, bobPub, SID, 2, K2, fromHex(G.wrap_to_bob_epoch2.eph_sk_hex));
  assert.equal(b64u.encode(wrap.w), G.wrap_to_bob_epoch2.w_b64u);
  const back = wrapOf(SID, wrapWire(wrap));
  assert.ok(back);
  const K = await openWrap(bob, back, alicePub);
  assert.ok(K);
  assert.equal(toHex(K), G.K2_hex);
  assert.equal(await openWrap(alice, back, alicePub), null);
});

test('U-11: the vector message opens for bob with K2', async () => {
  const m = G.message;
  const { wire } = await sealGroup(alice, { sid: SID, cid: G.channel_uid, epoch: 2, K: K2 }, { ...V.dm_envelope.inputs.inner, text: 'hello group' }, {
    mid: fromHex(m.mid),
    ts: m.ts,
    iv: fromHex(m.iv_hex)
  });
  assert.equal(wire.ct, m.ct_b64u);
  const ctx = {
    sid: SID,
    cid: G.channel_uid,
    rowFrom: V.alice.uuid,
    senderKey: async (kid: string) => (kid === b64u.encode(alicePub.kid) ? alicePub : null),
    epochKey: async (n: number) => (n === 2 ? K2 : null)
  };
  const opened = await openGroup(wire, ctx);
  assert.equal(opened.state, 'ok');
  if (opened.state === 'ok') assert.equal(opened.inner.text, 'hello group');
  assert.equal((await openGroup(wire, { ...ctx, cid: '66666666-6666-4666-8666-666666666666' })).state, 'bad');
  assert.equal((await openGroup(wire, { ...ctx, epochKey: async () => null })).state, 'nokey');
});

test('epochs survive the wire and a good chain checks out with every key', async () => {
  const epochs = (await chain()).map((e) => epochOf(SID, epochWire(e))!);
  assert.ok(epochs.every(Boolean));
  const got = await check(epochs);
  assert.equal(got.state, 'ok');
  if (got.state !== 'ok') return;
  assert.equal(got.newest, 2);
  assert.equal(toHex(got.keys.get(1)!), G.K1_hex);
  assert.equal(toHex(got.keys.get(2)!), G.K2_hex);
  assert.ok(keyMatches(got.keys.get(1)!, epochs[0]!));
});

test('a wrong members_hash is refused', async () => {
  const [one, two] = await chain();
  assert.equal((await check([one, two], { members: [V.alice.uuid] })).state, 'bad');
  assert.equal(verifyEpoch(two, alicePub, [V.alice.uuid, '77777777-7777-4777-8777-777777777777']), false);
});

test('a bad epoch_sig is refused', async () => {
  const [one, two] = await chain();
  const sig = Uint8Array.from(two.sig);
  sig[0]! ^= 1;
  assert.equal((await check([one, { ...two, sig }])).state, 'bad');
  assert.equal((await check([one, two], { creatorKey: () => bobPub })).state, 'bad');
});

test('a commit mismatch is refused', async () => {
  const [one, two] = await chain();
  const commit = Uint8Array.from(two.commit);
  commit[31]! ^= 1;
  assert.equal((await check([one, { ...two, commit }], { creatorKey: () => alicePub })).state, 'bad');
  const wrongKey = Uint8Array.from(K2);
  wrongKey[0]! ^= 1;
  assert.equal((await check([one, two], { opened: new Map([[2, wrongKey]]) })).state, 'bad');
});

test('a broken prev chain is refused', async () => {
  const [one] = await chain();
  const other = await createEpoch(alice, SID, 2, 'remove', members, fromHex('30'.repeat(32)), K2);
  assert.equal((await check([one, other.epoch])).state, 'bad');
  const [, two] = await chain();
  assert.equal((await check([two])).state, 'bad');
});

test('a creator who is not a member is refused', async () => {
  const [one, two] = await chain();
  assert.equal((await check([one, two], { members: [V.bob.uuid], roster: undefined })).state, 'bad');
  assert.equal((await check([one, two], { members: null, roster: [V.bob.uuid] })).state, 'bad');
  await assert.rejects(createEpoch(alice, SID, 1, 'create', [V.bob.uuid], null));
});

test('no wraps means waiting for keys, not bad', async () => {
  const epochs = await chain();
  const got = await check(epochs, { opened: new Map() });
  assert.equal(got.state, 'nokey');
});

test('only the older key still walks back but leaves the newest unread', async () => {
  const epochs = await chain();
  const got = await check(epochs, { opened: new Map([[1, K1]]) });
  assert.equal(got.state, 'ok');
  if (got.state === 'ok') {
    assert.equal(got.keys.has(2), false);
    assert.equal(got.newest, 2);
  }
});

test('malformed epoch and wrap wires are refused', async () => {
  const [one] = await chain();
  const w = epochWire(one);
  assert.equal(epochOf(SID, { ...w, reason: 'party' }), null);
  assert.equal(epochOf(SID, { ...w, commit: 'AAAA' }), null);
  assert.equal(epochOf(SID, { ...w, created_by: 'alice' }), null);
  const wrap = wrapWire(await wrapTo(alice, bobPub, SID, 1, K1));
  assert.equal(wrapOf(SID, { ...wrap, w: 'AAAA' }), null);
  assert.equal(wrapOf(SID, { ...wrap, epoch: 0 }), null);
});
