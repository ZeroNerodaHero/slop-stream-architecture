import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';

import type { ShieldPasskey, ShieldPasskeyBody } from '../api.ts';
import { b64u, type Bytes, cat, enc, L, random, sameBytes, u8, uuid16 } from './codec.ts';
import { SEED_BYTES } from './keys.ts';
import { gcmOpen, gcmSeal } from './primitives.ts';

export const PRF_BYTES = 32;
export const BROKEN_KEY = 'shield:pk-broken';
export const NUDGE_KEY = 'shield:pk-nudge';
export const NUDGE_MS = 30 * 24 * 60 * 60 * 1000;
const TIMEOUT = 120000;

export type PasskeyFailure = 'cancelled' | 'no-prf' | 'already' | 'address' | 'gcm' | 'stale' | 'unsupported' | 'none';

export class PasskeyError extends Error {
  readonly why: PasskeyFailure;
  readonly cred: string | null;
  constructor(why: PasskeyFailure, cred: string | null = null) {
    super(why);
    this.name = 'PasskeyError';
    this.why = why;
    this.cred = cred;
  }
}

export const AAGUIDS: Record<string, string> = {
  'fbfc3007-154e-4ecc-8c0b-6e020557d7bd': 'iCloud Keychain',
  'ea9b8d66-4d01-1d21-3ce4-b6b48cb575d4': 'Google Password Manager',
  '08987058-cadc-4b81-b6e1-30de50dcbe96': 'Windows Hello',
  '9ddd1817-af5a-4672-a2b9-3e3dd95000a9': 'Windows Hello',
  '6028b017-b1d4-4c02-b4b3-afcdafc96bb2': 'Windows Hello',
  'bada5566-a7aa-401f-bd96-45619a55120d': '1Password',
  'd548826e-79b4-db40-a3d8-11116f7e8349': 'Bitwarden'
};

const uuidOf = (b: Uint8Array): string => {
  const h = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
};

export const aaguidLabel = (aaguid: Uint8Array | null | undefined): string => {
  if (!aaguid || aaguid.length !== 16 || aaguid.every((x) => x === 0)) return 'Passkey';
  return AAGUIDS[uuidOf(aaguid)] ?? 'Passkey';
};

export const aaguidOf = (authData: ArrayBuffer | Uint8Array | null | undefined): Bytes | null => {
  if (!authData) return null;
  const bytes = authData instanceof Uint8Array ? authData : new Uint8Array(authData);
  if (bytes.length < 53) return null;
  return bytes.slice(37, 53) as Bytes;
};

export const deviceLabel = (ua: string): string => {
  const os = /iPhone/.test(ua)
    ? 'iPhone'
    : /iPad/.test(ua)
      ? 'iPad'
      : /Android/.test(ua)
        ? 'Android'
        : /Mac OS X|Macintosh/.test(ua)
          ? 'Mac'
          : /Windows/.test(ua)
            ? 'Windows'
            : /Linux/.test(ua)
              ? 'Linux'
              : '';
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /Firefox\/|FxiOS/.test(ua)
      ? 'Firefox'
      : /Chrome\/|CriOS/.test(ua)
        ? 'Chrome'
        : /Safari\//.test(ua)
          ? 'Safari'
          : '';
  if (browser && os) return `${browser} on ${os}`;
  return browser || os;
};

export const passkeyLabel = (aaguid: Uint8Array | null, ua: string): string => {
  const where = deviceLabel(ua);
  return (where ? `${aaguidLabel(aaguid)} · ${where}` : aaguidLabel(aaguid)).slice(0, 40);
};

export const normalizePrf = (x: unknown): Bytes => {
  if (x instanceof ArrayBuffer) return new Uint8Array(x) as Bytes;
  if (ArrayBuffer.isView(x)) return new Uint8Array(x.buffer.slice(x.byteOffset, x.byteOffset + x.byteLength)) as Bytes;
  if (Array.isArray(x)) return Uint8Array.from(x as number[]) as Bytes;
  throw new PasskeyError('no-prf');
};

export const prfOutput = (x: unknown): Bytes => {
  if (x === undefined || x === null) throw new PasskeyError('no-prf');
  const out = normalizePrf(x);
  if (out.length !== PRF_BYTES) {
    out.fill(0);
    throw new PasskeyError('no-prf');
  }
  return out;
};

export const credHashOf = (credId: Uint8Array): Bytes => sha256(credId) as Bytes;

export const prfInput = (prfSalt: Uint8Array): Bytes => sha256(cat(L('nodentity/shield/v1/prf-input'), prfSalt)) as Bytes;

export const wrapKeyBytes = (prfOut: Uint8Array, prfSalt: Uint8Array, accountId: string, credHash: Uint8Array): Bytes =>
  hkdf(sha256, prfOut, prfSalt, cat(L('nodentity/shield/v1/passkey-wrap'), uuid16(accountId), credHash), 32) as Bytes;

export const passkeyAad = (accountId: string, credHash: Uint8Array, kid: Uint8Array): Bytes =>
  cat(enc(L('nodentity/shield/v1/passkey-blob')), enc(u8(1)), enc(uuid16(accountId)), enc(credHash), enc(kid));

const wrapKey = async (prfOut: Uint8Array, prfSalt: Uint8Array, accountId: string, credHash: Uint8Array): Promise<CryptoKey> => {
  const raw = wrapKeyBytes(prfOut, prfSalt, accountId, credHash);
  try {
    return await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
  } finally {
    raw.fill(0);
  }
};

export type Wrapped = { iv: Bytes; ct: Bytes };

export const wrapSeed = async (
  seed: Uint8Array,
  prfOut: Uint8Array,
  w: { prfSalt: Uint8Array; accountId: string; credHash: Uint8Array; kid: Uint8Array },
  iv: Uint8Array = random(12)
): Promise<Wrapped & { back: boolean }> => {
  if (seed.length !== SEED_BYTES) throw new Error('bad seed');
  const wk = await wrapKey(prfOut, w.prfSalt, w.accountId, w.credHash);
  const aad = passkeyAad(w.accountId, w.credHash, w.kid);
  const ct = await gcmSeal(wk, iv, seed, aad);
  const back = await gcmOpen(wk, iv, ct, aad).catch(() => null);
  const same = !!back && sameBytes(back, seed);
  back?.fill(0);
  return { iv: Uint8Array.from(iv) as Bytes, ct, back: same };
};

export const openSeed = async (row: Pick<ShieldPasskey, 'prf_salt' | 'kid' | 'iv' | 'ct'>, credHash: Uint8Array, prfOut: Uint8Array, accountId: string): Promise<Bytes> => {
  const wk = await wrapKey(prfOut, b64u.decode(row.prf_salt), accountId, credHash);
  let seed: Bytes;
  try {
    seed = await gcmOpen(wk, b64u.decode(row.iv), b64u.decode(row.ct), passkeyAad(accountId, credHash, b64u.decode(row.kid)));
  } catch {
    throw new PasskeyError('gcm');
  }
  if (seed.length !== SEED_BYTES) {
    seed.fill(0);
    throw new PasskeyError('gcm');
  }
  return seed;
};

export const isTauri = (): boolean => typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

const stored = (key: string): string | null => {
  try {
    return globalThis.localStorage?.getItem(key) ?? null;
  } catch {
    return null;
  }
};

const keep = (key: string, value: string | null) => {
  try {
    if (value === null) globalThis.localStorage?.removeItem(key);
    else globalThis.localStorage?.setItem(key, value);
  } catch {
  }
};

export type PrfSupport = 'no' | 'maybe';

type Capabilities = Record<string, boolean | undefined>;

export type SupportProbe = {
  hasApi: boolean;
  secure: boolean;
  capabilities: Capabilities | null;
  tauri: boolean;
  broken: boolean;
};

export const supportFrom = (p: SupportProbe): PrfSupport => {
  if (!p.hasApi || !p.secure) return 'no';
  if (p.capabilities && p.capabilities['extension:prf'] === false) return 'no';
  if (p.tauri && p.broken) return 'no';
  return 'maybe';
};

export const prfSupport = async (): Promise<PrfSupport> => {
  const pkc = typeof window !== 'undefined' ? (window.PublicKeyCredential as (typeof PublicKeyCredential & { getClientCapabilities?: () => Promise<Capabilities> }) | undefined) : undefined;
  let capabilities: Capabilities | null = null;
  try {
    capabilities = (await pkc?.getClientCapabilities?.()) ?? null;
  } catch {
    capabilities = null;
  }
  return supportFrom({
    hasApi: !!pkc && typeof navigator !== 'undefined' && !!navigator.credentials,
    secure: typeof window !== 'undefined' && window.isSecureContext,
    capabilities,
    tauri: isTauri(),
    broken: stored(BROKEN_KEY) === '1'
  });
};

export const nudgeDue = (now = Date.now()): boolean => {
  const at = Number(stored(NUDGE_KEY) ?? 0);
  return !Number.isFinite(at) || now - at >= NUDGE_MS;
};

export const dismissNudge = (now = Date.now()) => keep(NUDGE_KEY, String(now));

export const resetNudge = () => keep(NUDGE_KEY, null);

const failureOf = (err: unknown): PasskeyFailure => {
  if (err instanceof PasskeyError) return err.why;
  const name = err instanceof Error || (typeof DOMException !== 'undefined' && err instanceof DOMException) ? (err as Error).name : '';
  if (name === 'NotAllowedError' || name === 'AbortError') return 'cancelled';
  if (name === 'InvalidStateError') return 'already';
  if (name === 'SecurityError') return 'address';
  if (name === 'NotSupportedError') return 'unsupported';
  return 'unsupported';
};

export const asPasskeyError = (err: unknown): PasskeyError => {
  const why = failureOf(err);
  const name = err instanceof Error ? err.name : '';
  if (isTauri() && (name === 'NotSupportedError' || name === 'SecurityError')) keep(BROKEN_KEY, '1');
  return err instanceof PasskeyError ? err : new PasskeyError(why);
};

export const createOptions = (o: { rpId: string; accountId: string; name: string; challenge: Uint8Array; existing: string[]; prfSalt: Uint8Array }): PublicKeyCredentialCreationOptions => ({
  rp: { id: o.rpId, name: 'nodentity private messages' },
  user: { id: uuid16(o.accountId), name: `${o.name} · private messages`, displayName: `${o.name} · private messages` },
  challenge: o.challenge as Bytes,
  pubKeyCredParams: [
    { type: 'public-key', alg: -7 },
    { type: 'public-key', alg: -257 },
    { type: 'public-key', alg: -8 }
  ],
  authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
  excludeCredentials: o.existing.map((id) => ({ type: 'public-key' as const, id: b64u.decode(id) })),
  hints: ['client-device'],
  extensions: { prf: { eval: { first: prfInput(o.prfSalt) } } },
  timeout: TIMEOUT
}) as PublicKeyCredentialCreationOptions;

export const getOptions = (o: { rpId: string; challenge: Uint8Array; passkeys: Pick<ShieldPasskey, 'cred_id' | 'prf_salt' | 'transports'>[] }): PublicKeyCredentialRequestOptions => ({
  rpId: o.rpId,
  challenge: o.challenge as Bytes,
  userVerification: 'required',
  allowCredentials: o.passkeys.map((p) => ({ type: 'public-key' as const, id: b64u.decode(p.cred_id), transports: p.transports as AuthenticatorTransport[] })),
  extensions: { prf: { evalByCredential: Object.fromEntries(o.passkeys.map((p) => [p.cred_id, { first: prfInput(b64u.decode(p.prf_salt)) }])) } },
  timeout: TIMEOUT
});

type PrfResults = { enabled?: boolean; results?: { first?: unknown } };

const prfOf = (cred: PublicKeyCredential): PrfResults => ((cred.getClientExtensionResults() as { prf?: PrfResults }).prf ?? {}) as PrfResults;

const signalUnknown = (rpId: string, credentialId: string) => {
  const pkc = window.PublicKeyCredential as unknown as { signalUnknownCredential?: (o: { rpId: string; credentialId: string }) => Promise<void> };
  void pkc.signalUnknownCredential?.({ rpId, credentialId }).catch(() => undefined);
};

export const forgetPasskey = (rpId: string, credId: string) => {
  try {
    signalUnknown(rpId, credId);
  } catch {
  }
};

const assert = async (rpId: string, passkeys: Pick<ShieldPasskey, 'cred_id' | 'prf_salt' | 'transports'>[]): Promise<PublicKeyCredential> => {
  const cred = (await navigator.credentials.get({ publicKey: getOptions({ rpId, challenge: random(32), passkeys }) })) as PublicKeyCredential | null;
  if (!cred) throw new PasskeyError('cancelled');
  return cred;
};

export type AddInput = { seed: Uint8Array; accountId: string; name: string; kid: Uint8Array; rpId: string; existing: string[] };

export const addPasskey = async (input: AddInput): Promise<ShieldPasskeyBody> => {
  const prfSalt = random(32);
  let prfOut: Bytes | null = null;
  try {
    const cred = (await navigator.credentials.create({
      publicKey: createOptions({ rpId: input.rpId, accountId: input.accountId, name: input.name, challenge: random(32), existing: input.existing, prfSalt })
    })) as PublicKeyCredential | null;
    if (!cred) throw new PasskeyError('cancelled');
    const credId = new Uint8Array(cred.rawId) as Bytes;
    const credIdText = b64u.encode(credId);
    const made = prfOf(cred);
    if (made.enabled !== true) {
      signalUnknown(input.rpId, credIdText);
      throw new PasskeyError('no-prf');
    }
    const response = cred.response as AuthenticatorAttestationResponse;
    const transports = typeof response.getTransports === 'function' ? response.getTransports() : [];
    if (made.results?.first !== undefined) prfOut = prfOutput(made.results.first);
    else {
      const again = await assert(input.rpId, [{ cred_id: credIdText, prf_salt: b64u.encode(prfSalt), transports }]);
      prfOut = prfOutput(prfOf(again).results?.first);
    }
    const credHash = credHashOf(credId);
    const wrapped = await wrapSeed(input.seed, prfOut, { prfSalt, accountId: input.accountId, credHash, kid: input.kid });
    if (!wrapped.back) throw new PasskeyError('gcm');
    const aaguid = aaguidOf(typeof response.getAuthenticatorData === 'function' ? response.getAuthenticatorData() : null);
    return {
      cred_id: credIdText,
      prf_salt: b64u.encode(prfSalt),
      kid: b64u.encode(input.kid),
      iv: b64u.encode(wrapped.iv),
      ct: b64u.encode(wrapped.ct),
      label: passkeyLabel(aaguid, typeof navigator !== 'undefined' ? navigator.userAgent : ''),
      ...(aaguid && !aaguid.every((x) => x === 0) ? { aaguid: b64u.encode(aaguid) } : {}),
      transports: transports.filter((t) => ['internal', 'hybrid', 'usb', 'nfc', 'ble', 'smart-card'].includes(t)).slice(0, 6)
    };
  } catch (err) {
    throw asPasskeyError(err);
  } finally {
    prfOut?.fill(0);
  }
};

export type Unlocked = { row: ShieldPasskey; seed: Bytes };

export const rowFor = (passkeys: ShieldPasskey[], credHash: Uint8Array): ShieldPasskey | null => passkeys.find((p) => sameBytes(b64u.decode(p.cred_hash), credHash)) ?? null;

export const unlockWithPasskey = async (passkeys: ShieldPasskey[], accountId: string, rpId: string): Promise<Unlocked> => {
  if (passkeys.length === 0) throw new PasskeyError('none');
  let prfOut: Bytes | null = null;
  try {
    const cred = await assert(rpId, passkeys);
    const credHash = credHashOf(new Uint8Array(cred.rawId));
    const row = rowFor(passkeys, credHash);
    if (!row) throw new PasskeyError('gcm');
    try {
      prfOut = prfOutput(prfOf(cred).results?.first);
      return { row, seed: await openSeed(row, credHash, prfOut, accountId) };
    } catch (err) {
      throw err instanceof PasskeyError ? new PasskeyError(err.why, row.cred_hash) : err;
    }
  } catch (err) {
    throw asPasskeyError(err);
  } finally {
    prfOut?.fill(0);
  }
};

export const PASSKEY_WORDS: Record<PasskeyFailure, string> = {
  cancelled: '',
  'no-prf': "this passkey can't unlock private messages",
  already: 'this passkey is already added',
  address: "passkeys don't work on this address",
  gcm: "this passkey couldn't unlock your messages",
  stale: 'this passkey has old keys',
  unsupported: "passkeys don't work in this browser",
  none: 'no passkey yet'
};
