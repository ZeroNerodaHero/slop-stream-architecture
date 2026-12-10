import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';

import type { ShieldKey } from '../api.ts';
import { type Bytes, b64u, cat, enc, L, random, u8, u64, utf8, uuid16 } from './codec.ts';
import { deriveFromSeed, SEED_BYTES } from './keys.ts';
import { allZero, gcmOpen, gcmSeal, sharedWith } from './primitives.ts';
import { EMOJI } from './safety-code.ts';
import { type SeedDeps, useSeedWith } from './seed-use.ts';

export const LINK_VERSION = 1;
export const LINK_ROLE = 2;
export const LINK_ID_BYTES = 16;
export const QS_BYTES = 16;
export const PAYLOAD_BYTES = 89;
export const LINK_CT_BYTES = 105;
export const LINK_TTL_MS = 120_000;
export const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export type Via = 1 | 2;

export const linkCommit = (linkId: Uint8Array, epkC: Uint8Array): Bytes => sha256(cat(L('nodentity/shield/v1/link-commit'), linkId, epkC)) as Bytes;

export const linkTranscript = (accountId: string, linkId: Uint8Array, via: Via, epkC: Uint8Array, epkJ: Uint8Array, role = LINK_ROLE): Bytes =>
  cat(enc(L('nodentity/shield/v1/link')), enc(u8(LINK_VERSION)), enc(uuid16(accountId)), enc(linkId), enc(u8(role)), enc(u8(via)), enc(epkC), enc(epkJ));

export const linkSecret = (via: Via, secret: Uint8Array | string): Bytes => {
  if (via === 1) {
    if (typeof secret === 'string' || secret.length !== QS_BYTES) throw new Error('bad qr secret');
    return Uint8Array.from(secret) as Bytes;
  }
  if (typeof secret !== 'string' || !/^[0-9A-HJKMNP-TV-Z]{5}$/i.test(secret)) throw new Error('bad code');
  return utf8(secret.toUpperCase());
};

export type Sas = { emoji: string[]; digits: string; value: number };

export type LinkKeys = { key: Bytes; sas: Sas };

export const sasOf = (bytes: Uint8Array): Sas => {
  const value = ((bytes[0] ?? 0) << 16) | ((bytes[1] ?? 0) << 8) | (bytes[2] ?? 0);
  const emoji = [18, 12, 6, 0].map((s) => EMOJI[(value >> s) & 63] ?? '');
  const d = String(value).padStart(8, '0');
  return { emoji, digits: `${d.slice(0, 4)} ${d.slice(4)}`, value };
};

export const linkKeys = (shared: Uint8Array, s: Uint8Array, transcript: Uint8Array): LinkKeys => {
  if (allZero(shared)) throw new Error('low-order point');
  const salt = sha256(cat(L('nodentity/shield/v1/link-secret'), s));
  const th = sha256(transcript);
  const key = hkdf(sha256, shared, salt, cat(L('nodentity/shield/v1/link-key'), th), 32) as Bytes;
  const sas = hkdf(sha256, shared, salt, cat(L('nodentity/shield/v1/link-sas'), th), 3);
  return { key, sas: sasOf(sas) };
};

export const linkShared = (sk: Uint8Array, pk: Uint8Array): Bytes => sharedWith(sk, pk);

export const linkPayload = (seed: Uint8Array, kid: Uint8Array, createdMs: number): Bytes => {
  if (seed.length !== SEED_BYTES || kid.length !== 16) throw new Error('bad payload');
  return cat(u8(LINK_VERSION), seed, kid, u64(createdMs));
};

export const sealPayload = async (key: Uint8Array, payload: Uint8Array, transcript: Uint8Array, iv: Uint8Array = random(12)): Promise<{ iv: Bytes; ct: Bytes }> => ({
  iv: Uint8Array.from(iv) as Bytes,
  ct: await gcmSeal(key, iv, payload, transcript)
});

export const openPayload = (key: Uint8Array, iv: Uint8Array, ct: Uint8Array, transcript: Uint8Array): Promise<Bytes> => {
  if (iv.length !== 12 || ct.length !== LINK_CT_BYTES) return Promise.reject(new Error('bad link ciphertext'));
  return gcmOpen(key, iv, ct, transcript);
};

export type Received = { ok: true; seed: Bytes; kid: Bytes; createdMs: number } | { ok: false; why: 'bad' | 'stale' };

export const checkPayload = (payload: Uint8Array, accountId: string, serverKid: string | null): Received => {
  if (payload.length !== PAYLOAD_BYTES || payload[0] !== LINK_VERSION) return { ok: false, why: 'bad' };
  const seed = payload.slice(1, 1 + SEED_BYTES) as Bytes;
  const kid = payload.slice(1 + SEED_BYTES, 17 + SEED_BYTES) as Bytes;
  const createdMs = Number(new DataView(payload.buffer, payload.byteOffset + 17 + SEED_BYTES, 8).getBigUint64(0));
  const derived = deriveFromSeed(seed, accountId);
  try {
    const mine = b64u.encode(derived.kid);
    if (mine !== b64u.encode(kid) || !serverKid || mine !== serverKid) {
      seed.fill(0);
      return { ok: false, why: 'stale' };
    }
    return { ok: true, seed, kid, createdMs };
  } finally {
    derived.xsk.fill(0);
    derived.edSeed.fill(0);
    derived.cacheKey.fill(0);
  }
};

export const receiveSeed = async (deps: SeedDeps, payload: Uint8Array, accountId: string, current: ShieldKey | null): Promise<'ok' | 'bad' | 'stale'> => {
  const got = checkPayload(payload, accountId, current?.kid ?? null);
  if (!got.ok) return got.why;
  try {
    const { result } = await useSeedWith(deps, got.seed, current?.kid ?? null, accountId, current);
    return result === 'ok' ? 'ok' : 'stale';
  } finally {
    got.seed.fill(0);
  }
};

export const randomCode = (n = 5): string => Array.from(random(n), (b) => CROCKFORD[b & 31]).join('');

export const foldCode = (text: string): string => text.toUpperCase().replace(/O/g, '0').replace(/[IL]/g, '1').replace(/[\s-]/g, '');

export const parseCode = (text: string): { handle: string; ts: string } | null => {
  const folded = foldCode(text);
  if (folded.length !== 10 || ![...folded].every((c) => CROCKFORD.includes(c))) return null;
  return { handle: folded.slice(0, 5), ts: folded.slice(5) };
};

export const formatCode = (handle: string, ts: string): string => `${handle}-${ts}`;

export const qrFragment = (linkId: Uint8Array, qs: Uint8Array): string => b64u.encode(cat(u8(LINK_VERSION), u8(LINK_ROLE), linkId, qs));

export const qrUrl = (origin: string, linkId: Uint8Array, qs: Uint8Array): string => `${origin}/link#${qrFragment(linkId, qs)}`;

export type QrLink = { linkId: Bytes; qs: Bytes };

export const parseFragment = (fragment: string): QrLink | null => {
  try {
    const bytes = b64u.decode(fragment.replace(/^#/, ''));
    if (bytes.length !== 2 + LINK_ID_BYTES + QS_BYTES || bytes[0] !== LINK_VERSION || bytes[1] !== LINK_ROLE) return null;
    return { linkId: bytes.slice(2, 2 + LINK_ID_BYTES) as Bytes, qs: bytes.slice(2 + LINK_ID_BYTES) as Bytes };
  } catch {
    return null;
  }
};

export const parseQrUrl = (text: string, origin: string): QrLink | null => {
  try {
    const url = new URL(text.trim());
    if (url.origin !== origin || url.pathname !== '/link' || url.search) return null;
    return parseFragment(url.hash);
  } catch {
    return null;
  }
};

export type LinkEntry = { via: 1; linkId: Bytes; qs: Bytes } | { via: 2; handle: string; ts: string };

export const parseLinkInput = (text: string, origin: string): LinkEntry | null => {
  const qr = parseQrUrl(text, origin);
  if (qr) return { via: 1, ...qr };
  const code = parseCode(text);
  return code ? { via: 2, ...code } : null;
};
