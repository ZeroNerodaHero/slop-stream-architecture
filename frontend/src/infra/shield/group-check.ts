import { type Bytes, b64u, isUuid, sameBytes } from './codec.ts';
import { type Epoch, keyMatches, REASONS, type Reason, verifyEpoch, walkChain, type Wrap } from './group-keys.ts';
import type { PublicKey } from './keys.ts';

export type EpochWire = {
  epoch: number;
  created_by: string;
  creator_kid: string;
  commit: string;
  prev: string | null;
  members_hash: string;
  reason: string;
  sig: string;
  created_at?: number;
};

export type WrapWire = { user: string; epoch: number; recipient_kid: string; wrapper: string; wrapper_kid: string; epk: string; w: string; sig: string };

const bytesOf = (raw: unknown, n?: number): Bytes | null => {
  if (typeof raw !== 'string') return null;
  try {
    const b = b64u.decode(raw);
    return n === undefined || b.length === n ? b : null;
  } catch {
    return null;
  }
};

const isEpochNumber = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 1;

export function epochOf(shieldId: string, w: EpochWire): Epoch | null {
  if (!w || !isEpochNumber(w.epoch) || !isUuid(w.created_by) || !(REASONS as readonly string[]).includes(w.reason)) return null;
  const creatorKid = bytesOf(w.creator_kid, 16);
  const commit = bytesOf(w.commit, 32);
  const prev = w.prev === null ? null : bytesOf(w.prev, 40);
  const membersHash = bytesOf(w.members_hash, 32);
  const sig = bytesOf(w.sig, 64);
  if (!creatorKid || !commit || (w.prev !== null && !prev) || !membersHash || !sig) return null;
  return { shieldId, epoch: w.epoch, creator: w.created_by, creatorKid, commit, prev, membersHash, reason: w.reason as Reason, sig };
}

export const epochWire = (e: Epoch): EpochWire => ({
  epoch: e.epoch,
  created_by: e.creator,
  creator_kid: b64u.encode(e.creatorKid),
  commit: b64u.encode(e.commit),
  prev: e.prev ? b64u.encode(e.prev) : null,
  members_hash: b64u.encode(e.membersHash),
  reason: e.reason,
  sig: b64u.encode(e.sig)
});

export function wrapOf(shieldId: string, w: WrapWire): Wrap | null {
  if (!w || !isEpochNumber(w.epoch) || !isUuid(w.user) || !isUuid(w.wrapper)) return null;
  const memberKid = bytesOf(w.recipient_kid, 16);
  const wrapperKid = bytesOf(w.wrapper_kid, 16);
  const epk = bytesOf(w.epk, 32);
  const wrapped = bytesOf(w.w, 40);
  const sig = bytesOf(w.sig, 64);
  if (!memberKid || !wrapperKid || !epk || !wrapped || !sig) return null;
  return { shieldId, epoch: w.epoch, member: w.user, memberKid, wrapper: w.wrapper, wrapperKid, epk, w: wrapped, sig };
}

export const wrapWire = (w: Wrap): WrapWire => ({
  user: w.member,
  epoch: w.epoch,
  recipient_kid: b64u.encode(w.memberKid),
  wrapper: w.wrapper,
  wrapper_kid: b64u.encode(w.wrapperKid),
  epk: b64u.encode(w.epk),
  w: b64u.encode(w.w),
  sig: b64u.encode(w.sig)
});

export type GroupCheck = {
  shieldId: string;
  epochs: Epoch[];
  opened: Map<number, Uint8Array>;
  creatorKey: (e: Epoch) => PublicKey | null;
  members: string[] | null;
  roster?: string[];
};

export type Checked = { state: 'ok'; keys: Map<number, Bytes>; newest: number } | { state: 'bad' } | { state: 'nokey'; newest: number };

const BAD: Checked = { state: 'bad' };

export async function checkGroup(c: GroupCheck): Promise<Checked> {
  const epochs = [...c.epochs].sort((a, b) => a.epoch - b.epoch);
  if (epochs.length === 0) return BAD;
  if (epochs.some((e, i) => e.epoch !== i + 1 || e.shieldId !== c.shieldId)) return BAD;
  const newest = epochs[epochs.length - 1]!;
  if (c.roster && !c.roster.includes(newest.creator)) return BAD;
  for (const e of epochs) {
    const key = c.creatorKey(e);
    if (!key || !verifyEpoch(e, key, e === newest ? c.members : null)) return BAD;
  }
  for (const [n, K] of c.opened) {
    const e = epochs[n - 1];
    if (!e || !keyMatches(K, e)) return BAD;
  }
  const top = Math.max(0, ...c.opened.keys());
  if (top === 0) return { state: 'nokey', newest: newest.epoch };
  const walked = await walkChain(c.opened.get(top)!, epochs, top);
  if (!walked) return BAD;
  for (const [n, K] of c.opened) if (!sameBytes(walked.get(n) ?? new Uint8Array(0), K)) return BAD;
  return { state: 'ok', keys: walked, newest: newest.epoch };
}
