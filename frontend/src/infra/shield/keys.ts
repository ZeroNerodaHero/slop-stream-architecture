import { ed25519, x25519 } from '@noble/curves/ed25519.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { mnemonicToSeedSync } from '@scure/bip39';

import { type Bytes, b64u, cat, enc, L, sameBytes, u64, uuid16 } from './codec.ts';
import { normalize, validate } from './phrase.ts';

export type Derived = {
  seed: Bytes;
  xsk: Bytes;
  xpk: Bytes;
  edSeed: Bytes;
  edpk: Bytes;
  kid: Bytes;
  cacheKey: Bytes;
};

export type PublicKey = {
  userId: string;
  kid: Bytes;
  x25519: Bytes;
  ed25519: Bytes;
  bindingSig: Bytes;
  createdMs: number;
};

export type WireKey = { user_id: string; name?: string; kid: string; x25519: string; ed25519: string; binding_sig: string; created_ms: number };

export const kidOf = (edpk: Uint8Array, xpk: Uint8Array): Bytes => sha256(cat(L('nodentity/shield/v1/kid'), new Uint8Array([0]), edpk, xpk)).slice(0, 16) as Bytes;

export const SEED_BYTES = 64;

export const seedOf = (phrase: string): Bytes => {
  const clean = normalize(phrase);
  if (!validate(clean)) throw new Error('bad phrase');
  return mnemonicToSeedSync(clean, '') as Bytes;
};

export const derive = (phrase: string, accountId: string): Derived => deriveFromSeed(seedOf(phrase), accountId);

export const deriveFromSeed = (seed: Uint8Array, accountId: string): Derived => {
  if (seed.length !== SEED_BYTES) throw new Error('bad seed');
  const salt = cat(L('nodentity/shield/v1/account:'), uuid16(accountId));
  const xsk = hkdf(sha256, seed, salt, L('nodentity/shield/v1/x25519'), 32) as Bytes;
  const edSeed = hkdf(sha256, seed, salt, L('nodentity/shield/v1/ed25519'), 32) as Bytes;
  const cacheKey = hkdf(sha256, seed, salt, L('nodentity/shield/v1/local-cache'), 32) as Bytes;
  const xpk = x25519.getPublicKey(xsk) as Bytes;
  const edpk = ed25519.getPublicKey(edSeed) as Bytes;
  return { seed: seed as Bytes, xsk, xpk, edSeed, edpk, kid: kidOf(edpk, xpk), cacheKey };
};

export const bindingTranscript = (accountId: string, xpk: Uint8Array, edpk: Uint8Array, createdMs: number): Bytes =>
  cat(enc('nodentity/shield/v1/bind'), enc(uuid16(accountId)), enc(xpk), enc(edpk), enc(u64(createdMs)));

export const bindingSig = (k: Pick<Derived, 'xpk' | 'edpk' | 'edSeed'>, accountId: string, createdMs: number): Bytes =>
  ed25519.sign(bindingTranscript(accountId, k.xpk, k.edpk, createdMs), k.edSeed) as Bytes;

export const verifyBinding = (key: PublicKey): boolean => {
  if (key.kid.length !== 16 || key.x25519.length !== 32 || key.ed25519.length !== 32 || key.bindingSig.length !== 64) return false;
  if (!sameBytes(kidOf(key.ed25519, key.x25519), key.kid)) return false;
  try {
    return ed25519.verify(key.bindingSig, bindingTranscript(key.userId, key.x25519, key.ed25519, key.createdMs), key.ed25519, { zip215: false });
  } catch {
    return false;
  }
};

export const publicOf = (k: Derived, accountId: string, createdMs: number): PublicKey => ({
  userId: accountId,
  kid: k.kid,
  x25519: k.xpk,
  ed25519: k.edpk,
  bindingSig: bindingSig(k, accountId, createdMs),
  createdMs
});

export const toWire = (k: PublicKey): WireKey => ({
  user_id: k.userId,
  kid: b64u.encode(k.kid),
  x25519: b64u.encode(k.x25519),
  ed25519: b64u.encode(k.ed25519),
  binding_sig: b64u.encode(k.bindingSig),
  created_ms: k.createdMs
});

export const fromWire = (w: WireKey): PublicKey | null => {
  try {
    const key: PublicKey = {
      userId: w.user_id,
      kid: b64u.decode(w.kid),
      x25519: b64u.decode(w.x25519),
      ed25519: b64u.decode(w.ed25519),
      bindingSig: b64u.decode(w.binding_sig),
      createdMs: w.created_ms
    };
    return verifyBinding(key) ? key : null;
  } catch {
    return null;
  }
};

const PKCS8_X25519 = Uint8Array.from([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x04, 0x22, 0x04, 0x20]);
const PKCS8_ED25519 = Uint8Array.from([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20]);

export type Support = { x25519: boolean; ed25519: boolean };

let support: Promise<Support> | null = null;

export const webCryptoSupport = (): Promise<Support> => {
  support ??= (async () => {
    const tryKey = async (name: 'X25519' | 'Ed25519', usages: KeyUsage[]) => {
      try {
        await crypto.subtle.generateKey({ name }, false, usages);
        return true;
      } catch {
        return false;
      }
    };
    return { x25519: await tryKey('X25519', ['deriveBits']), ed25519: await tryKey('Ed25519', ['sign', 'verify']) };
  })();
  return support;
};

export const importX25519 = (xsk: Uint8Array): Promise<CryptoKey> =>
  crypto.subtle.importKey('pkcs8', cat(PKCS8_X25519, xsk), { name: 'X25519' }, false, ['deriveBits']);

export const importEd25519 = (edSeed: Uint8Array): Promise<CryptoKey> =>
  crypto.subtle.importKey('pkcs8', cat(PKCS8_ED25519, edSeed), { name: 'Ed25519' }, false, ['sign']);

export const importAesGcm = (raw: Uint8Array, usages: KeyUsage[] = ['encrypt', 'decrypt']): Promise<CryptoKey> =>
  crypto.subtle.importKey('raw', raw as Bytes, { name: 'AES-GCM' }, false, usages);
