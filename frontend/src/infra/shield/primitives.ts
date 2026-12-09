import { ed25519, x25519 } from '@noble/curves/ed25519.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';

import type { Bytes } from './codec.ts';
import type { Derived } from './keys.ts';

export type Signer = {
  userId: string;
  kid: Bytes;
  xpk: Bytes;
  edpk: Bytes;
  sign: (message: Bytes) => Promise<Bytes>;
  dh: (peer: Bytes) => Promise<Bytes>;
};

export const allZero = (b: Uint8Array) => b.every((x) => x === 0);

export const hkdf32 = (ikm: Uint8Array, salt: Uint8Array, info: Uint8Array): Bytes => hkdf(sha256, ikm, salt, info, 32) as Bytes;

export const digest = (b: Uint8Array): Bytes => sha256(b) as Bytes;

export const ephemeral = (fixed?: Uint8Array) => {
  const sk = (fixed ? Uint8Array.from(fixed) : x25519.utils.randomSecretKey()) as Bytes;
  return { sk, pk: x25519.getPublicKey(sk) as Bytes };
};

export const sharedWith = (sk: Uint8Array, pk: Uint8Array): Bytes => {
  const shared = x25519.getSharedSecret(sk, pk) as Bytes;
  if (allZero(shared)) throw new Error('low-order point');
  return shared;
};

export const verifySig = (sig: Uint8Array, message: Uint8Array, edpk: Uint8Array): boolean => {
  try {
    return ed25519.verify(sig, message, edpk, { zip215: false });
  } catch {
    return false;
  }
};

export const wrapKey = async (kek: Uint8Array, key: Uint8Array): Promise<Bytes> => {
  const kk = await crypto.subtle.importKey('raw', kek as Bytes, 'AES-KW', false, ['wrapKey']);
  const ck = await crypto.subtle.importKey('raw', key as Bytes, 'AES-GCM', true, ['encrypt']);
  return new Uint8Array(await crypto.subtle.wrapKey('raw', ck, kk, 'AES-KW'));
};

export const unwrapRaw = async (kek: Uint8Array, wrapped: Uint8Array): Promise<Bytes> => {
  const kk = await crypto.subtle.importKey('raw', kek as Bytes, 'AES-KW', false, ['unwrapKey']);
  const k = await crypto.subtle.unwrapKey('raw', wrapped as Bytes, kk, 'AES-KW', 'AES-GCM', true, ['encrypt']);
  return new Uint8Array(await crypto.subtle.exportKey('raw', k));
};

export const unwrapGcm = async (kek: Uint8Array, wrapped: Uint8Array): Promise<CryptoKey> => {
  const kk = await crypto.subtle.importKey('raw', kek as Bytes, 'AES-KW', false, ['unwrapKey']);
  return crypto.subtle.unwrapKey('raw', wrapped as Bytes, kk, 'AES-KW', 'AES-GCM', false, ['decrypt']);
};

export const gcmSeal = async (key: Uint8Array | CryptoKey, iv: Uint8Array, plaintext: Uint8Array, aad: Uint8Array): Promise<Bytes> => {
  const k = key instanceof Uint8Array ? await crypto.subtle.importKey('raw', key as Bytes, 'AES-GCM', false, ['encrypt']) : key;
  return new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv as Bytes, additionalData: aad as Bytes, tagLength: 128 }, k, plaintext as Bytes));
};

export const gcmOpen = async (key: Uint8Array | CryptoKey, iv: Uint8Array, ciphertext: Uint8Array, aad: Uint8Array): Promise<Bytes> => {
  const k = key instanceof Uint8Array ? await crypto.subtle.importKey('raw', key as Bytes, 'AES-GCM', false, ['decrypt']) : key;
  return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: iv as Bytes, additionalData: aad as Bytes, tagLength: 128 }, k, ciphertext as Bytes));
};

export const rawSigner = (k: Derived, userId: string): Signer => ({
  userId,
  kid: k.kid,
  xpk: k.xpk,
  edpk: k.edpk,
  sign: async (message) => ed25519.sign(message, k.edSeed) as Bytes,
  dh: async (peer) => sharedWith(k.xsk, peer)
});

export const cryptoKeySigner = (keys: { userId: string; kid: Bytes; xpk: Bytes; edpk: Bytes; x: CryptoKey; ed: CryptoKey }): Signer => ({
  userId: keys.userId,
  kid: keys.kid,
  xpk: keys.xpk,
  edpk: keys.edpk,
  sign: async (message) => new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, keys.ed, message)),
  dh: async (peer) => {
    const pub = await crypto.subtle.importKey('raw', peer, { name: 'X25519' }, true, []);
    const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'X25519', public: pub }, keys.x, 256));
    if (allZero(shared)) throw new Error('low-order point');
    return shared;
  }
});
