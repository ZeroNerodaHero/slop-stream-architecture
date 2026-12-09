import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';

import { type Bytes, cat, enc, fromHex, L, random, sameBytes, toHex, u64, uuid16 } from './codec.ts';
import type { PublicKey } from './keys.ts';
import { ephemeral, hkdf32, sharedWith, type Signer, unwrapRaw, verifySig, wrapKey } from './primitives.ts';

export const REASONS = ['create', 'remove', 'leave', 'ban', 'manual', 'keys-reset'] as const;
export type Reason = (typeof REASONS)[number];

export type Epoch = {
  shieldId: string;
  epoch: number;
  creator: string;
  creatorKid: Bytes;
  commit: Bytes;
  prev: Bytes | null;
  membersHash: Bytes;
  reason: Reason;
  sig: Bytes;
};

export type Wrap = { shieldId: string; epoch: number; member: string; memberKid: Bytes; wrapper: string; wrapperKid: Bytes; epk: Bytes; w: Bytes; sig: Bytes };

export const newEpochKey = (): Bytes => random(32);

export const epochCommit = (K: Uint8Array, shieldId: string, n: number): Bytes =>
  hmac(sha256, K, cat(L('nodentity/shield/v1/epoch-commit'), uuid16(shieldId), u64(n))) as Bytes;

const chainKek = (Kn: Uint8Array, shieldId: string, n: number) => hkdf32(Kn, uuid16(shieldId), cat(L('nodentity/shield/v1/chain'), u64(n)));

export const chainPrev = (Kn: Uint8Array, Kprev: Uint8Array, shieldId: string, n: number): Promise<Bytes> => wrapKey(chainKek(Kn, shieldId, n), Kprev);

export const chainBack = (Kn: Uint8Array, prev: Uint8Array, shieldId: string, n: number): Promise<Bytes> => unwrapRaw(chainKek(Kn, shieldId, n), prev);

export const membersHash = (members: string[]): Bytes => {
  const sorted = [...new Set(members)].map((m) => toHex(uuid16(m))).sort();
  return sha256(cat(...sorted.map(fromHex))) as Bytes;
};

export const epochTranscript = (e: Omit<Epoch, 'sig'>): Bytes =>
  cat(
    enc('nodentity/shield/v1/epoch'),
    enc(uuid16(e.shieldId)),
    enc(u64(e.epoch)),
    enc(uuid16(e.creator)),
    enc(e.creatorKid),
    enc(e.commit),
    enc(e.prev ?? new Uint8Array(0)),
    enc(L(e.reason)),
    enc(e.membersHash)
  );

const groupKek = (shared: Uint8Array, epk: Uint8Array, rxpk: Uint8Array, shieldId: string, n: number, member: string) =>
  hkdf32(shared, cat(epk, rxpk), cat(L('nodentity/shield/v1/wrap/group'), uuid16(shieldId), u64(n), uuid16(member)));

export const wrapTranscript = (w: Omit<Wrap, 'sig'>): Bytes =>
  cat(
    enc('nodentity/shield/v1/wrap'),
    enc(uuid16(w.shieldId)),
    enc(u64(w.epoch)),
    enc(uuid16(w.member)),
    enc(w.memberKid),
    enc(uuid16(w.wrapper)),
    enc(w.wrapperKid),
    enc(w.epk),
    enc(w.w)
  );

export const wrapTo = async (wrapper: Signer, member: PublicKey, shieldId: string, n: number, K: Uint8Array, ephSk?: Uint8Array): Promise<Wrap> => {
  const eph = ephemeral(ephSk);
  try {
    const kek = groupKek(sharedWith(eph.sk, member.x25519), eph.pk, member.x25519, shieldId, n, member.userId);
    const w = await wrapKey(kek, K);
    const body = { shieldId, epoch: n, member: member.userId, memberKid: member.kid, wrapper: wrapper.userId, wrapperKid: wrapper.kid, epk: eph.pk, w };
    return { ...body, sig: await wrapper.sign(wrapTranscript(body)) };
  } finally {
    eph.sk.fill(0);
  }
};

export const openWrap = async (me: Signer, wrap: Wrap, wrapperKey: PublicKey): Promise<Bytes | null> => {
  if (wrap.member !== me.userId || !sameBytes(wrap.memberKid, me.kid)) return null;
  if (wrapperKey.userId !== wrap.wrapper || !sameBytes(wrapperKey.kid, wrap.wrapperKid)) return null;
  if (!verifySig(wrap.sig, wrapTranscript(wrap), wrapperKey.ed25519)) return null;
  try {
    const shared = await me.dh(wrap.epk);
    const K = await unwrapRaw(groupKek(shared, wrap.epk, me.xpk, wrap.shieldId, wrap.epoch, me.userId), wrap.w);
    shared.fill(0);
    return K;
  } catch {
    return null;
  }
};

export const createEpoch = async (
  creator: Signer,
  shieldId: string,
  n: number,
  reason: Reason,
  members: string[],
  previous: Uint8Array | null,
  fixedK?: Uint8Array
): Promise<{ K: Bytes; epoch: Epoch }> => {
  if ((n === 1) !== (previous === null)) throw new Error('epoch chain');
  if (!members.includes(creator.userId)) throw new Error('creator is not a member');
  const K = (fixedK ? Uint8Array.from(fixedK) : newEpochKey()) as Bytes;
  const body: Omit<Epoch, 'sig'> = {
    shieldId,
    epoch: n,
    creator: creator.userId,
    creatorKid: creator.kid,
    commit: epochCommit(K, shieldId, n),
    prev: previous ? await chainPrev(K, previous, shieldId, n) : null,
    membersHash: membersHash(members),
    reason
  };
  return { K, epoch: { ...body, sig: await creator.sign(epochTranscript(body)) } };
};

export const verifyEpoch = (e: Epoch, creatorKey: PublicKey, members: string[] | null): boolean => {
  if (!(REASONS as readonly string[]).includes(e.reason)) return false;
  if ((e.epoch === 1) !== (e.prev === null)) return false;
  if (creatorKey.userId !== e.creator || !sameBytes(creatorKey.kid, e.creatorKid)) return false;
  if (members && (!members.includes(e.creator) || !sameBytes(membersHash(members), e.membersHash))) return false;
  return verifySig(e.sig, epochTranscript(e), creatorKey.ed25519);
};

export const keyMatches = (K: Uint8Array, e: Pick<Epoch, 'shieldId' | 'epoch' | 'commit'>): boolean => sameBytes(epochCommit(K, e.shieldId, e.epoch), e.commit);

export const walkChain = async (Kn: Uint8Array, epochs: Epoch[], from: number, downTo = 1): Promise<Map<number, Bytes> | null> => {
  const byN = new Map(epochs.map((e) => [e.epoch, e]));
  const out = new Map<number, Bytes>();
  let K = Uint8Array.from(Kn) as Bytes;
  for (let n = from; n >= downTo; n--) {
    const e = byN.get(n);
    if (!e || !keyMatches(K, e)) return null;
    out.set(n, K);
    if (n === downTo) break;
    if (!e.prev) return null;
    try {
      K = await chainBack(K, e.prev, e.shieldId, n);
    } catch {
      return null;
    }
  }
  return out;
};
