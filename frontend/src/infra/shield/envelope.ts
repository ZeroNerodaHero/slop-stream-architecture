import { type Bytes, b64u, cat, enc, fromUtf8, isUuid, L, pad, random, toHex, u32, u64, u8, unpad, utf8, uuid16 } from './codec.ts';
import { type Inner, parseInner } from './inner.ts';
import type { PublicKey } from './keys.ts';
import { digest, ephemeral, gcmOpen, gcmSeal, hkdf32, sharedWith, type Signer, unwrapGcm, verifySig, wrapKey } from './primitives.ts';

export const MAX_ENV_BYTES = 16 * 1024;
const MIN_CT = 16 + 256;

export type DmWire = {
  v: 1;
  t: 'dm';
  from: string;
  to: string;
  mid: string;
  ts: number;
  skid: string;
  epk: string;
  keys: { kid: string; w: string }[];
  iv: string;
  ct: string;
  sig: string;
};

export type GroupWire = {
  v: 1;
  t: 'group';
  sid: string;
  cid: string;
  epoch: number;
  from: string;
  mid: string;
  ts: number;
  skid: string;
  iv: string;
  ct: string;
  sig: string;
};

export type Opened = { state: 'ok'; inner: Inner; mid: string; ts: number; from: string } | { state: 'bad' | 'update' | 'nokey' };

export type DmFixed = { mid?: Uint8Array; ts?: number; ephSk?: Uint8Array; cek?: Uint8Array; iv?: Uint8Array };

const dmKek = (shared: Uint8Array, epk: Uint8Array, rxpk: Uint8Array, mid: Uint8Array) =>
  hkdf32(shared, cat(epk, rxpk), cat(L('nodentity/shield/v1/wrap/dm'), mid));

export const dmHeader = (w: { from: string; to: string; mid: Bytes; ts: number; skid: Bytes; epk: Bytes; keys: { kid: Bytes; w: Bytes }[]; iv: Bytes }): Bytes =>
  cat(
    enc('nodentity/shield/v1/dm'),
    enc(u8(1)),
    enc(uuid16(w.from)),
    enc(uuid16(w.to)),
    enc(w.mid),
    enc(u64(w.ts)),
    enc(w.skid),
    enc(w.epk),
    enc(u32(w.keys.length)),
    ...w.keys.map((k) => cat(enc(k.kid), enc(k.w))),
    enc(w.iv)
  );

const sigInput = (header: Uint8Array, ct: Uint8Array) => cat(enc('nodentity/shield/v1/sig'), header, enc(digest(ct)));

export const sealDm = async (me: Signer, peer: PublicKey, inner: Inner, fixed: DmFixed = {}): Promise<{ wire: DmWire; header: Bytes }> => {
  if (peer.userId === me.userId) throw new Error('that is you');
  const mid = (fixed.mid ?? random(16)) as Bytes;
  const ts = fixed.ts ?? Date.now();
  const cek = (fixed.cek ?? random(32)) as Bytes;
  const iv = (fixed.iv ?? random(12)) as Bytes;
  const eph = ephemeral(fixed.ephSk);
  try {
    const recips = [
      { kid: me.kid, xpk: me.xpk },
      { kid: peer.kid, xpk: peer.x25519 }
    ].sort((a, b) => toHex(a.kid).localeCompare(toHex(b.kid)));
    const keys: { kid: Bytes; w: Bytes }[] = [];
    for (const r of recips) keys.push({ kid: r.kid, w: await wrapKey(dmKek(sharedWith(eph.sk, r.xpk), eph.pk, r.xpk, mid), cek) });
    const header = dmHeader({ from: me.userId, to: peer.userId, mid, ts, skid: me.kid, epk: eph.pk, keys, iv });
    const ct = await gcmSeal(cek, iv, pad(utf8(JSON.stringify(inner))), header);
    const sig = await me.sign(sigInput(header, ct));
    const wire: DmWire = {
      v: 1,
      t: 'dm',
      from: me.userId,
      to: peer.userId,
      mid: b64u.encode(mid),
      ts,
      skid: b64u.encode(me.kid),
      epk: b64u.encode(eph.pk),
      keys: keys.map((k) => ({ kid: b64u.encode(k.kid), w: b64u.encode(k.w) })),
      iv: b64u.encode(iv),
      ct: b64u.encode(ct),
      sig: b64u.encode(sig)
    };
    if (JSON.stringify(wire).length > MAX_ENV_BYTES) throw new Error('message too big');
    return { wire, header };
  } finally {
    cek.fill(0);
    eph.sk.fill(0);
  }
};

const DM_KEYS = ['ct', 'epk', 'from', 'iv', 'keys', 'mid', 'sig', 'skid', 't', 'to', 'ts', 'v'];
const GROUP_KEYS = ['cid', 'ct', 'epoch', 'from', 'iv', 'mid', 'sid', 'sig', 'skid', 't', 'ts', 'v'];

const exactKeys = (x: Record<string, unknown>, want: string[]) => {
  const have = Object.keys(x).sort();
  return have.length === want.length && have.every((k, i) => k === want[i]);
};

const bytesOf = (x: unknown, len?: number, min?: number): Bytes | null => {
  if (typeof x !== 'string' || !/^[A-Za-z0-9_-]*$/.test(x)) return null;
  try {
    const b = b64u.decode(x);
    if (len !== undefined && b.length !== len) return null;
    if (min !== undefined && b.length < min) return null;
    return b;
  } catch {
    return null;
  }
};

const isTs = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0;

export const versionOf = (raw: unknown): number | null => {
  if (typeof raw !== 'object' || raw === null) return null;
  const v = (raw as { v?: unknown }).v;
  return typeof v === 'number' && Number.isInteger(v) ? v : null;
};

type ParsedDm = { from: string; to: string; mid: Bytes; ts: number; skid: Bytes; epk: Bytes; keys: { kid: Bytes; w: Bytes }[]; iv: Bytes; ct: Bytes; sig: Bytes };

export const parseDm = (raw: unknown): ParsedDm | null => {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const x = raw as Record<string, unknown>;
  if (!exactKeys(x, DM_KEYS) || x.v !== 1 || x.t !== 'dm') return null;
  if (!isUuid(x.from) || !isUuid(x.to) || x.from === x.to || !isTs(x.ts)) return null;
  const mid = bytesOf(x.mid, 16);
  const skid = bytesOf(x.skid, 16);
  const epk = bytesOf(x.epk, 32);
  const iv = bytesOf(x.iv, 12);
  const ct = bytesOf(x.ct, undefined, MIN_CT);
  const sig = bytesOf(x.sig, 64);
  if (!mid || !skid || !epk || !iv || !ct || !sig) return null;
  if (!Array.isArray(x.keys) || x.keys.length !== 2) return null;
  const keys: { kid: Bytes; w: Bytes }[] = [];
  for (const k of x.keys) {
    if (typeof k !== 'object' || k === null || !exactKeys(k as Record<string, unknown>, ['kid', 'w'])) return null;
    const kid = bytesOf((k as { kid: unknown }).kid, 16);
    const w = bytesOf((k as { w: unknown }).w, 40);
    if (!kid || !w) return null;
    keys.push({ kid, w });
  }
  if (toHex(keys[0]!.kid) >= toHex(keys[1]!.kid)) return null;
  return { from: x.from, to: x.to, mid, ts: x.ts, skid, epk, keys, iv, ct, sig };
};

export type DmContext = {
  me: Signer;
  thread: [string, string];
  rowFrom: string;
  senderKey: (kid: string) => Promise<PublicKey | null>;
};

export const openDm = async (raw: unknown, ctx: DmContext): Promise<Opened> => {
  const v = versionOf(raw);
  if (v !== null && v > 1) return { state: 'update' };
  const w = parseDm(raw);
  if (!w) return { state: 'bad' };
  const pair = [w.from, w.to].sort().join(' ');
  if (pair !== [...ctx.thread].sort().join(' ') || w.from !== ctx.rowFrom) return { state: 'bad' };
  const sender = await ctx.senderKey(b64u.encode(w.skid));
  if (!sender || sender.userId !== w.from || b64u.encode(sender.kid) !== b64u.encode(w.skid)) return { state: 'bad' };
  if (!w.keys.some((k) => b64u.encode(k.kid) === b64u.encode(w.skid))) return { state: 'bad' };
  const header = dmHeader(w);
  if (!verifySig(w.sig, sigInput(header, w.ct), sender.ed25519)) return { state: 'bad' };
  const mine = w.keys.find((k) => b64u.encode(k.kid) === b64u.encode(ctx.me.kid));
  if (!mine) return { state: 'nokey' };
  try {
    const shared = await ctx.me.dh(w.epk);
    const cek = await unwrapGcm(dmKek(shared, w.epk, ctx.me.xpk, w.mid), mine.w);
    shared.fill(0);
    const pt = await gcmOpen(cek, w.iv, w.ct, header);
    const inner = parseInner(JSON.parse(fromUtf8(unpad(pt))));
    if (!inner) return { state: 'bad' };
    return { state: 'ok', inner, mid: b64u.encode(w.mid), ts: w.ts, from: w.from };
  } catch {
    return { state: 'bad' };
  }
};

export const groupHeader = (w: { sid: string; cid: string; epoch: number; from: string; mid: Bytes; ts: number; skid: Bytes; iv: Bytes }): Bytes =>
  cat(
    enc('nodentity/shield/v1/group'),
    enc(u8(1)),
    enc(uuid16(w.sid)),
    enc(uuid16(w.cid)),
    enc(u64(w.epoch)),
    enc(uuid16(w.from)),
    enc(w.mid),
    enc(u64(w.ts)),
    enc(w.skid),
    enc(w.iv)
  );

export const groupMsgKey = (K: Uint8Array, mid: Uint8Array, sid: string, cid: string): Bytes =>
  hkdf32(K, mid, cat(L('nodentity/shield/v1/group-msg'), enc(uuid16(sid)), enc(uuid16(cid))));

export const sealGroup = async (
  me: Signer,
  place: { sid: string; cid: string; epoch: number; K: Uint8Array },
  inner: Inner,
  fixed: { mid?: Uint8Array; ts?: number; iv?: Uint8Array } = {}
): Promise<{ wire: GroupWire; header: Bytes; msgKey: Bytes }> => {
  const mid = (fixed.mid ?? random(16)) as Bytes;
  const ts = fixed.ts ?? Date.now();
  const iv = (fixed.iv ?? random(12)) as Bytes;
  const header = groupHeader({ sid: place.sid, cid: place.cid, epoch: place.epoch, from: me.userId, mid, ts, skid: me.kid, iv });
  const msgKey = groupMsgKey(place.K, mid, place.sid, place.cid);
  const ct = await gcmSeal(msgKey, iv, pad(utf8(JSON.stringify(inner))), header);
  const sig = await me.sign(sigInput(header, ct));
  const wire: GroupWire = {
    v: 1,
    t: 'group',
    sid: place.sid,
    cid: place.cid,
    epoch: place.epoch,
    from: me.userId,
    mid: b64u.encode(mid),
    ts,
    skid: b64u.encode(me.kid),
    iv: b64u.encode(iv),
    ct: b64u.encode(ct),
    sig: b64u.encode(sig)
  };
  if (JSON.stringify(wire).length > MAX_ENV_BYTES) throw new Error('message too big');
  return { wire, header, msgKey };
};

export type GroupContext = {
  sid: string;
  cid: string;
  rowFrom: string;
  senderKey: (kid: string) => Promise<PublicKey | null>;
  epochKey: (epoch: number) => Promise<Uint8Array | null>;
};

export const openGroup = async (raw: unknown, ctx: GroupContext): Promise<Opened> => {
  const v = versionOf(raw);
  if (v !== null && v > 1) return { state: 'update' };
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { state: 'bad' };
  const x = raw as Record<string, unknown>;
  if (!exactKeys(x, GROUP_KEYS) || x.v !== 1 || x.t !== 'group') return { state: 'bad' };
  if (!isUuid(x.sid) || !isUuid(x.cid) || !isUuid(x.from) || !isTs(x.ts) || typeof x.epoch !== 'number' || !Number.isInteger(x.epoch) || x.epoch < 1) return { state: 'bad' };
  if (x.sid !== ctx.sid || x.cid !== ctx.cid || x.from !== ctx.rowFrom) return { state: 'bad' };
  const mid = bytesOf(x.mid, 16);
  const skid = bytesOf(x.skid, 16);
  const iv = bytesOf(x.iv, 12);
  const ct = bytesOf(x.ct, undefined, MIN_CT);
  const sig = bytesOf(x.sig, 64);
  if (!mid || !skid || !iv || !ct || !sig) return { state: 'bad' };
  const sender = await ctx.senderKey(b64u.encode(skid));
  if (!sender || sender.userId !== x.from || b64u.encode(sender.kid) !== b64u.encode(skid)) return { state: 'bad' };
  const header = groupHeader({ sid: x.sid, cid: x.cid, epoch: x.epoch, from: x.from, mid, ts: x.ts, skid, iv });
  if (!verifySig(sig, sigInput(header, ct), sender.ed25519)) return { state: 'bad' };
  const K = await ctx.epochKey(x.epoch);
  if (!K) return { state: 'nokey' };
  try {
    const msgKey = groupMsgKey(K, mid, x.sid, x.cid);
    const pt = await gcmOpen(msgKey, iv, ct, header);
    msgKey.fill(0);
    const inner = parseInner(JSON.parse(fromUtf8(unpad(pt))));
    if (!inner) return { state: 'bad' };
    return { state: 'ok', inner, mid: b64u.encode(mid), ts: x.ts, from: x.from };
  } catch {
    return { state: 'bad' };
  }
};
