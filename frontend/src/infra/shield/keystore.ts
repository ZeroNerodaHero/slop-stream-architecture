import { type Bytes, random } from './codec.ts';
import { get, put } from './db.ts';
import { type Derived, importAesGcm, importEd25519, importX25519, webCryptoSupport } from './keys.ts';
import { cryptoKeySigner, gcmOpen, gcmSeal, rawSigner, type Signer } from './primitives.ts';

export type SelfRecord = {
  id: 'self';
  accountId: string;
  kid: Bytes;
  xpk: Bytes;
  edpk: Bytes;
  createdMs: number;
  cache: CryptoKey;
  x: CryptoKey | null;
  ed: CryptoKey | null;
  basic: { dk: CryptoKey; iv: Bytes; sealed: Bytes } | null;
};

export const loadSelf = () => get<SelfRecord>('self', 'self');

export const keepSelf = async (k: Derived, accountId: string, createdMs: number): Promise<SelfRecord> => {
  const support = await webCryptoSupport();
  const cache = await importAesGcm(k.cacheKey);
  let record: SelfRecord;
  if (support.x25519 && support.ed25519) {
    record = { id: 'self', accountId, kid: k.kid, xpk: k.xpk, edpk: k.edpk, createdMs, cache, x: await importX25519(k.xsk), ed: await importEd25519(k.edSeed), basic: null };
  } else {
    const dk = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    const iv = random(12);
    const secrets = new Uint8Array(64);
    secrets.set(k.xsk, 0);
    secrets.set(k.edSeed, 32);
    const sealed = await gcmSeal(dk, iv, secrets, new TextEncoder().encode(`nodentity/shield/v1/basic:${accountId}`));
    secrets.fill(0);
    record = { id: 'self', accountId, kid: k.kid, xpk: k.xpk, edpk: k.edpk, createdMs, cache, x: null, ed: null, basic: { dk, iv, sealed } };
  }
  await put('self', 'self', record);
  return record;
};

export const signerOf = async (record: SelfRecord): Promise<Signer> => {
  if (record.x && record.ed) return cryptoKeySigner({ userId: record.accountId, kid: record.kid, xpk: record.xpk, edpk: record.edpk, x: record.x, ed: record.ed });
  if (!record.basic) throw new Error('no keys on this device');
  const secrets = await gcmOpen(record.basic.dk, record.basic.iv, record.basic.sealed, new TextEncoder().encode(`nodentity/shield/v1/basic:${record.accountId}`));
  const derived = { xsk: secrets.slice(0, 32), edSeed: secrets.slice(32, 64), xpk: record.xpk, edpk: record.edpk, kid: record.kid } as Derived;
  secrets.fill(0);
  return rawSigner(derived, record.accountId);
};

export const storageKind = (record: SelfRecord): 'device' | 'basic' => (record.basic ? 'basic' : 'device');

export { wipe } from './db.ts';
