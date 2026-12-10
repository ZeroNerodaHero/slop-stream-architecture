import { type Bytes, cat, L, random, uuid16 } from './codec.ts';
import { get, put } from './db.ts';
import { type Derived, importAesGcm, importEd25519, importX25519, SEED_BYTES, webCryptoSupport } from './keys.ts';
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
  link?: LinkCopy | null;
};

export type LinkCopy = { dk: CryptoKey; iv: Bytes; sealed: Bytes };

export const CAN_LINK_KEY = 'shield:can-link';

export const canLinkPhones = (): boolean => {
  try {
    return globalThis.localStorage?.getItem(CAN_LINK_KEY) !== '0';
  } catch {
    return true;
  }
};

const linkAad = (accountId: string): Bytes => cat(L('nodentity/shield/v1/link-copy:'), uuid16(accountId));

export const sealLink = async (seed: Uint8Array, accountId: string): Promise<LinkCopy> => {
  if (seed.length !== SEED_BYTES) throw new Error('bad seed');
  const dk = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const iv = random(12);
  return { dk, iv, sealed: await gcmSeal(dk, iv, seed, linkAad(accountId)) };
};

export const openLink = async (link: LinkCopy, accountId: string): Promise<Bytes> => {
  const seed = await gcmOpen(link.dk, link.iv, link.sealed, linkAad(accountId));
  if (seed.length !== SEED_BYTES) throw new Error('bad seed');
  return seed;
};

export const linkFor = (seed: Uint8Array | undefined, accountId: string, on: boolean): Promise<LinkCopy | null> =>
  seed && on ? sealLink(seed, accountId) : Promise.resolve(null);

export const seedFromLink = async (record: SelfRecord | undefined): Promise<Bytes | null> => {
  if (!record?.link) return null;
  try {
    return await openLink(record.link, record.accountId);
  } catch {
    return null;
  }
};

export const withoutLink = (record: SelfRecord): SelfRecord => ({ ...record, link: null });

export const setCanLinkPhones = async (on: boolean): Promise<void> => {
  try {
    if (on) globalThis.localStorage?.removeItem(CAN_LINK_KEY);
    else globalThis.localStorage?.setItem(CAN_LINK_KEY, '0');
  } catch {
  }
  if (on) return;
  const record = await loadSelf();
  if (record?.link) await put('self', 'self', withoutLink(record));
};

export const storeLink = async (seed: Uint8Array): Promise<void> => {
  const record = await loadSelf();
  if (!record || !canLinkPhones()) return;
  await put('self', 'self', { ...record, link: await sealLink(seed, record.accountId) });
};

export const loadSelf = () => get<SelfRecord>('self', 'self');

export const keepSelf = async (k: Derived, accountId: string, createdMs: number, seed?: Uint8Array, linkable = canLinkPhones()): Promise<SelfRecord> => {
  const link = await linkFor(seed, accountId, linkable);
  const support = await webCryptoSupport();
  const cache = await importAesGcm(k.cacheKey);
  let record: SelfRecord;
  if (support.x25519 && support.ed25519) {
    record = { id: 'self', accountId, kid: k.kid, xpk: k.xpk, edpk: k.edpk, createdMs, cache, x: await importX25519(k.xsk), ed: await importEd25519(k.edSeed), basic: null, link };
  } else {
    const dk = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    const iv = random(12);
    const secrets = new Uint8Array(64);
    secrets.set(k.xsk, 0);
    secrets.set(k.edSeed, 32);
    const sealed = await gcmSeal(dk, iv, secrets, new TextEncoder().encode(`nodentity/shield/v1/basic:${accountId}`));
    secrets.fill(0);
    record = { id: 'self', accountId, kid: k.kid, xpk: k.xpk, edpk: k.edpk, createdMs, cache, x: null, ed: null, basic: { dk, iv, sealed }, link };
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
