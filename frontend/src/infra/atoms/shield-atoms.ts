import { atom } from 'jotai';

import { api, ApiError, type ShieldConfig, type ShieldMe, type ShieldPasskey, type ShieldPasskeyBody } from '@/infra/api';
import { meAtom, myIdAtom } from '@/infra/atoms/auth-atoms';
import { b64u, type Bytes, random } from '@/infra/shield/codec';
import { forgetBooks } from '@/infra/shield/dm-store';
import { deriveFromSeed, seedOf } from '@/infra/shield/keys';
import { canLinkPhones, keepSelf, loadSelf, type SelfRecord, seedFromLink, setCanLinkPhones, signerOf, storageKind, storeLink, wipe } from '@/infra/shield/keystore';
import {
  aaguidOf,
  addPasskey,
  asPasskeyError,
  credHashOf,
  forgetPasskey,
  type PasskeyFailure,
  PasskeyError,
  passkeyLabel,
  unlockWithPasskey,
  wrapSeed
} from '@/infra/shield/passkey';
import { LOGIN_PRF_SALT, loginCreateOptions, loginPrf, loginPrfCheckOptions, prfResultsOf, registerBody, seedFromLogin } from '@/infra/shield/passkey-login';
import { normalize, validate } from '@/infra/shield/phrase';
import type { Signer } from '@/infra/shield/primitives';
import { receiveSeed } from '@/infra/shield/link';
import { type SeedDeps, type SeedResult, useSeedWith } from '@/infra/shield/seed-use';
import {
  loadShieldPasskeys,
  loginPasskeysAtom,
  passkeyLoginOnAtom,
  shieldBooted,
  shieldConfigAtom,
  shieldMeAtom,
  shieldPasskeysAtom,
  shieldPasskeysOnAtom,
  type ShieldState,
  shieldStateAtom
} from '@/infra/atoms/shield-state';
import { store } from '@/infra/store';

export const shieldStorageAtom = atom<'device' | 'basic' | null>(null);
export const shieldCanLinkAtom = atom(canLinkPhones());
export const shieldBusyAtom = atom(false);
export const shieldErrorAtom = atom('');

let signer: Signer | null = null;
let cacheKey: CryptoKey | null = null;
let loading: Promise<void> | null = null;

export const shieldSigner = () => signer;
export const shieldCacheKey = () => cacheKey;

const supported = () => typeof indexedDB !== 'undefined' && typeof crypto !== 'undefined' && !!crypto.subtle;

const setReady = async (record: SelfRecord) => {
  signer = await signerOf(record);
  cacheKey = record.cache;
  store.set(shieldStorageAtom, storageKind(record));
  store.set(shieldStateAtom, 'ready');
};

const forget = async (state: ShieldState) => {
  signer = null;
  cacheKey = null;
  forgetBooks();
  await wipe();
  store.set(shieldStorageAtom, null);
  store.set(shieldStateAtom, state);
};

const failed = async (err: unknown) => {
  if (err instanceof ApiError && err.status === 401) await forget('hidden');
  store.set(shieldErrorAtom, err instanceof Error ? err.message : 'something broke');
};

async function load(known?: ShieldConfig): Promise<void> {
  const me = store.get(meAtom);
  const myId = store.get(myIdAtom);
  if (!me || !myId) {
    store.set(shieldStateAtom, 'hidden');
    return;
  }
  const config = known ?? (await api.shieldConfig().catch(() => null));
  store.set(shieldConfigAtom, config);
  if (!config?.enabled.keys || !config.allowed) {
    store.set(shieldStateAtom, 'hidden');
    return;
  }
  if (!supported()) {
    store.set(shieldStateAtom, 'unsupported');
    return;
  }
  let info: ShieldMe;
  try {
    info = await api.shieldMe();
  } catch (err) {
    await failed(err);
    return;
  }
  store.set(shieldMeAtom, info);
  const local = await loadSelf().catch(() => undefined);
  if (local && local.accountId !== myId) {
    await forget('hidden');
  }
  const mine = local && local.accountId === myId ? local : undefined;
  if (!info.key) {
    if (mine) await forget('off');
    else store.set(shieldStateAtom, 'off');
    return;
  }
  if (mine && b64u.encode(mine.kid) === info.key.kid) {
    await setReady(mine);
    return;
  }
  if (mine) await forget('locked');
  else store.set(shieldStateAtom, 'locked');
}

export function loadShield(known?: ShieldConfig): Promise<void> {
  loading ??= load(known)
    .catch(() => store.set(shieldStateAtom, 'hidden'))
    .finally(() => {
      loading = null;
    });
  return loading;
}

const busy = async <T>(work: () => Promise<T>): Promise<T | null> => {
  store.set(shieldBusyAtom, true);
  store.set(shieldErrorAtom, '');
  try {
    return await work();
  } catch (err) {
    await failed(err);
    return null;
  } finally {
    store.set(shieldBusyAtom, false);
  }
};

const seedDeps: SeedDeps = { put: (body) => api.putShieldKeys(body), keep: (k, id, at, s) => keepSelf(k, id, at, s), ready: setReady, now: Date.now };

const useSeed = async (seed: Uint8Array, expectKid: string | null): Promise<SeedResult> => {
  const myId = store.get(myIdAtom);
  if (!myId) return 'bad';
  const { result, key } = await useSeedWith(seedDeps, seed, expectKid, myId, store.get(shieldMeAtom)?.key ?? null);
  if (result === 'ok') store.set(shieldMeAtom, { ...(store.get(shieldMeAtom) ?? { history: [], logins: 1 }), key });
  return result;
};

const useWords = async (phrase: string, expectKid: string | null): Promise<SeedResult> => {
  if (!store.get(myIdAtom) || !validate(phrase)) return 'bad';
  const seed = seedOf(normalize(phrase));
  try {
    return await useSeed(seed, expectKid);
  } finally {
    seed.fill(0);
  }
};

export type PasskeyUnlock = 'ok' | PasskeyFailure;

export const loadPasskeys = loadShieldPasskeys;

export type PasskeyTry = { result: PasskeyUnlock; cred: string | null };

export const unlockPasskey = async (): Promise<PasskeyTry> => {
  const myId = store.get(myIdAtom);
  const config = store.get(shieldConfigAtom);
  const current = store.get(shieldMeAtom)?.key?.kid ?? null;
  if (!myId || !config?.rp_id || !current) return { result: 'unsupported', cred: null };
  store.set(shieldBusyAtom, true);
  store.set(shieldErrorAtom, '');
  try {
    const list = (await loadShieldPasskeys()) ?? [];
    const { row, seed } = await unlockWithPasskey(list, myId, config.rp_id);
    try {
      if (row.kid !== current) return { result: 'stale', cred: row.cred_hash };
      const result = await useSeed(seed, current);
      if (result !== 'ok') return { result: result === 'mismatch' ? 'stale' : 'gcm', cred: row.cred_hash };
      void api.usedShieldPasskey(row.cred_hash).catch(() => undefined);
      return { result: 'ok', cred: row.cred_hash };
    } finally {
      seed.fill(0);
    }
  } catch (err) {
    if (err instanceof PasskeyError) return { result: err.why, cred: err.cred };
    await failed(err);
    return { result: 'unsupported', cred: null };
  } finally {
    store.set(shieldBusyAtom, false);
  }
};

const PASSKEY_TRANSPORTS = ['internal', 'hybrid', 'usb', 'nfc', 'ble', 'smart-card'];

const kidOfSeed = (seed: Uint8Array, myId: string): string => {
  const derived = deriveFromSeed(seed, myId);
  derived.xsk.fill(0);
  derived.edSeed.fill(0);
  derived.cacheKey.fill(0);
  return b64u.encode(derived.kid);
};

export type LoginAdd = PasskeyUnlock | 'login-only';

const shieldRowFor = async (cred: PublicKeyCredential, o: { seed: Uint8Array; myId: string; kid: string; rpId: string; label: string }): Promise<ShieldPasskeyBody | null> => {
  const response = cred.response as AuthenticatorAttestationResponse;
  const credId = new Uint8Array(cred.rawId) as Bytes;
  const credIdText = b64u.encode(credId);
  const transports = (typeof response.getTransports === 'function' ? response.getTransports() : []).filter((t) => PASSKEY_TRANSPORTS.includes(t)).slice(0, 6);
  const made = prfResultsOf(cred);
  if (made.enabled !== true && made.results?.first === undefined) return null;
  let prfOut: Bytes | null = null;
  try {
    prfOut =
      made.results?.first !== undefined
        ? loginPrf(cred)
        : loginPrf(
            (await navigator.credentials.get({ publicKey: loginPrfCheckOptions({ rpId: o.rpId, challenge: random(32), credId: credIdText, transports }) })) as PublicKeyCredential
          );
    if (!prfOut) return null;
    const wrapped = await wrapSeed(o.seed, prfOut, { prfSalt: LOGIN_PRF_SALT, accountId: o.myId, credHash: credHashOf(credId), kid: b64u.decode(o.kid) });
    if (!wrapped.back) return null;
    const aaguid = aaguidOf(typeof response.getAuthenticatorData === 'function' ? response.getAuthenticatorData() : null);
    return {
      cred_id: credIdText,
      prf_salt: b64u.encode(LOGIN_PRF_SALT),
      kid: o.kid,
      iv: b64u.encode(wrapped.iv),
      ct: b64u.encode(wrapped.ct),
      label: o.label,
      ...(aaguid && !aaguid.every((x) => x === 0) ? { aaguid: b64u.encode(aaguid) } : {}),
      transports
    };
  } catch {
    return null;
  } finally {
    prfOut?.fill(0);
  }
};

export const addLoginPasskey = async (o: { phrase?: string; replacing?: ShieldPasskey; any?: boolean } = {}): Promise<LoginAdd> => {
  const myId = store.get(myIdAtom);
  const me = store.get(meAtom);
  if (!myId || !me || !store.get(passkeyLoginOnAtom)) return 'unsupported';
  const kid = store.get(shieldMeAtom)?.key?.kid ?? null;
  const shieldOn = store.get(shieldPasskeysOnAtom) && store.get(shieldStateAtom) === 'ready' && !!kid;
  if (o.replacing && !shieldOn) return 'unsupported';
  store.set(shieldBusyAtom, true);
  store.set(shieldErrorAtom, '');
  let seed: Uint8Array | null = null;
  try {
    if (shieldOn && kid) {
      seed = o.phrase && validate(o.phrase) ? seedOf(normalize(o.phrase)) : await seedFromLink(await loadSelf().catch(() => undefined));
      if (seed && kidOfSeed(seed, myId) !== kid) {
        seed.fill(0);
        seed = null;
        if (!o.any) return 'stale';
      }
      if (!seed && !o.any) return 'none';
    }
    const begin = await api.beginLoginPasskey();
    const shieldRows = shieldOn ? ((await loadShieldPasskeys()) ?? []) : [];
    const exclude = [...begin.exclude, ...shieldRows.filter((p) => p.cred_hash !== o.replacing?.cred_hash).map((p) => p.cred_id)];
    const cred = (await navigator.credentials.create({
      publicKey: loginCreateOptions({ rpId: begin.rp_id, userId: b64u.decode(begin.user_id), name: me, challenge: b64u.decode(begin.challenge), exclude, timeout: begin.timeout_ms })
    })) as PublicKeyCredential | null;
    if (!cred) return 'cancelled';
    const response = cred.response as AuthenticatorAttestationResponse;
    const label = passkeyLabel(aaguidOf(typeof response.getAuthenticatorData === 'function' ? response.getAuthenticatorData() : null), typeof navigator !== 'undefined' ? navigator.userAgent : '');
    const { passkey } = await api.addLoginPasskey(registerBody(cred, label));
    store.set(loginPasskeysAtom, [...(store.get(loginPasskeysAtom) ?? []).filter((p) => p.cred_hash !== passkey.cred_hash), passkey]);
    if (!seed || !kid) return 'login-only';
    const body = await shieldRowFor(cred, { seed, myId, kid, rpId: begin.rp_id, label });
    if (!body) return 'login-only';
    const added = await api.addShieldPasskey(body).catch(() => null);
    if (!added) return 'login-only';
    store.set(shieldPasskeysAtom, [...(store.get(shieldPasskeysAtom) ?? []).filter((p) => p.cred_hash !== added.passkey.cred_hash), added.passkey]);
    if (o.phrase) await storeLink(seed).catch(() => undefined);
    const old = o.replacing;
    if (old) {
      await api.removeShieldPasskey(old.cred_hash).catch(() => undefined);
      store.set(shieldPasskeysAtom, (store.get(shieldPasskeysAtom) ?? []).filter((p) => p.cred_hash !== old.cred_hash));
      forgetPasskey(begin.rp_id, old.cred_id);
    }
    return 'ok';
  } catch (err) {
    if (err instanceof ApiError && err.status === 409) return 'already';
    if (err instanceof ApiError) {
      await failed(err);
      return 'unsupported';
    }
    return asPasskeyError(err).why;
  } finally {
    seed?.fill(0);
    store.set(shieldBusyAtom, false);
  }
};

export const upgradeForLogin = (row: ShieldPasskey) => addLoginPasskey({ replacing: row });

export const removeLoginPasskey = (cred: string) =>
  busy(async () => {
    const row = (store.get(loginPasskeysAtom) ?? []).find((p) => p.cred_hash === cred);
    await api.removeLoginPasskey(cred);
    store.set(loginPasskeysAtom, (store.get(loginPasskeysAtom) ?? []).filter((p) => p.cred_hash !== cred));
    store.set(shieldPasskeysAtom, (store.get(shieldPasskeysAtom) ?? []).filter((p) => p.cred_hash !== cred));
    const rpId = store.get(shieldConfigAtom)?.rp_id;
    if (row && rpId) forgetPasskey(rpId, row.cred_id);
    return true;
  });

export const unlockAfterLogin = async (credHash: Uint8Array, prfOut: Uint8Array): Promise<boolean> => {
  await shieldBooted();
  const myId = store.get(myIdAtom);
  const kid = store.get(shieldMeAtom)?.key?.kid ?? null;
  if (!myId || !kid || store.get(shieldStateAtom) !== 'locked' || !store.get(shieldPasskeysOnAtom)) return false;
  const got = await seedFromLogin({ passkeys: (await loadShieldPasskeys()) ?? [], credHash, prfOut, accountId: myId, kid });
  if (!got) return false;
  try {
    if (store.get(shieldStateAtom) !== 'locked') return false;
    if ((await useSeed(got.seed, kid)) !== 'ok') return false;
    void api.usedShieldPasskey(got.row.cred_hash).catch(() => undefined);
    return true;
  } finally {
    got.seed.fill(0);
  }
};

export const addShieldPasskey = async (phrase?: string): Promise<PasskeyUnlock> => {
  if (store.get(passkeyLoginOnAtom)) {
    const result = await addLoginPasskey({ phrase });
    return result === 'login-only' ? 'no-prf' : result;
  }
  const myId = store.get(myIdAtom);
  const me = store.get(meAtom);
  const config = store.get(shieldConfigAtom);
  const kid = store.get(shieldMeAtom)?.key?.kid;
  if (!myId || !me || !config?.rp_id || !kid || store.get(shieldStateAtom) !== 'ready') return 'unsupported';
  store.set(shieldBusyAtom, true);
  store.set(shieldErrorAtom, '');
  let seed: Uint8Array | null = null;
  try {
    seed = phrase && validate(phrase) ? seedOf(normalize(phrase)) : await seedFromLink(await loadSelf());
    if (!seed) return 'none';
    if (b64u.encode(deriveFromSeed(seed, myId).kid) !== kid) return 'stale';
    const existing = ((await loadShieldPasskeys()) ?? []).map((p) => p.cred_id);
    const body = await addPasskey({ seed, accountId: myId, name: me, kid: b64u.decode(kid), rpId: config.rp_id, existing });
    const { passkey } = await api.addShieldPasskey(body);
    store.set(shieldPasskeysAtom, [...(store.get(shieldPasskeysAtom) ?? []).filter((p) => p.cred_hash !== passkey.cred_hash), passkey]);
    if (phrase) await storeLink(seed).catch(() => undefined);
    return 'ok';
  } catch (err) {
    if (err instanceof PasskeyError) return err.why;
    if (err instanceof ApiError && err.status === 409) return err.message === 'keys changed' ? 'stale' : 'already';
    await failed(err);
    return 'unsupported';
  } finally {
    seed?.fill(0);
    store.set(shieldBusyAtom, false);
  }
};

export const renameShieldPasskey = (cred: string, label: string) =>
  busy(async () => {
    const { passkey } = await api.renameShieldPasskey(cred, label);
    store.set(shieldPasskeysAtom, (store.get(shieldPasskeysAtom) ?? []).map((p) => (p.cred_hash === cred ? passkey : p)));
    return passkey;
  });

export const removeShieldPasskey = (cred: string) =>
  busy(async () => {
    const row = (store.get(shieldPasskeysAtom) ?? []).find((p) => p.cred_hash === cred);
    await api.removeShieldPasskey(cred);
    store.set(shieldPasskeysAtom, (store.get(shieldPasskeysAtom) ?? []).filter((p) => p.cred_hash !== cred));
    if (store.get(loginPasskeysAtom)) store.set(loginPasskeysAtom, (store.get(loginPasskeysAtom) ?? []).filter((p) => p.cred_hash !== cred));
    const rpId = store.get(shieldConfigAtom)?.rp_id;
    if (row && rpId) forgetPasskey(rpId, row.cred_id);
    return true;
  });

export const unlockWithLink = async (payload: Uint8Array): Promise<'ok' | 'bad' | 'stale'> => {
  const myId = store.get(myIdAtom);
  if (!myId || store.get(shieldStateAtom) !== 'locked') return 'bad';
  store.set(shieldBusyAtom, true);
  try {
    return await receiveSeed(seedDeps, payload, myId, store.get(shieldMeAtom)?.key ?? null);
  } catch (err) {
    await failed(err);
    return 'bad';
  } finally {
    store.set(shieldBusyAtom, false);
  }
};

export type GiveSeed = { seed: Uint8Array; kid: Uint8Array; createdMs: number };

const giveSeedOf = (seed: Uint8Array): GiveSeed | 'stale' => {
  const myId = store.get(myIdAtom);
  const key = store.get(shieldMeAtom)?.key;
  if (!myId || !key || store.get(shieldStateAtom) !== 'ready') return 'stale';
  const derived = deriveFromSeed(seed, myId);
  const kid = derived.kid;
  derived.xsk.fill(0);
  derived.edSeed.fill(0);
  derived.cacheKey.fill(0);
  if (b64u.encode(kid) !== key.kid) return 'stale';
  return { seed, kid, createdMs: key.created_ms };
};

export const seedFromCopy = async (): Promise<GiveSeed | null> => {
  const seed = await seedFromLink(await loadSelf().catch(() => undefined));
  if (!seed) return null;
  const got = giveSeedOf(seed);
  if (got === 'stale') {
    seed.fill(0);
    return null;
  }
  return got;
};

export const seedFromPasskey = async (): Promise<GiveSeed | PasskeyFailure> => {
  const myId = store.get(myIdAtom);
  const rpId = store.get(shieldConfigAtom)?.rp_id;
  if (!myId || !rpId) return 'unsupported';
  try {
    const { row, seed } = await unlockWithPasskey((await loadShieldPasskeys()) ?? [], myId, rpId);
    const got = giveSeedOf(seed);
    if (got === 'stale') {
      seed.fill(0);
      return 'stale';
    }
    void api.usedShieldPasskey(row.cred_hash).catch(() => undefined);
    await storeLink(seed).catch(() => undefined);
    return got;
  } catch (err) {
    if (err instanceof PasskeyError) return err.why;
    await failed(err);
    return 'unsupported';
  }
};

export const seedFromWords = async (phrase: string): Promise<GiveSeed | 'bad' | 'stale'> => {
  if (!validate(phrase)) return 'bad';
  const seed = seedOf(normalize(phrase));
  const got = giveSeedOf(seed);
  if (got === 'stale') {
    seed.fill(0);
    return 'stale';
  }
  await storeLink(seed).catch(() => undefined);
  return got;
};

export const hasLinkCopy = async (): Promise<boolean> => !!(await loadSelf().catch(() => undefined))?.link;

export const setLinkPhones = async (on: boolean) => {
  await setCanLinkPhones(on);
  store.set(shieldCanLinkAtom, on);
};

export const confirmSetup = (phrase: string) => busy(() => useWords(phrase, null));

export const unlockShield = (phrase: string) => busy(() => useWords(phrase, store.get(shieldMeAtom)?.key?.kid ?? null));

export const resetShield = (phrase: string) => busy(() => useWords(phrase, null));

export const lockShield = () => busy(() => forget('locked'));

export const turnOffShield = () =>
  busy(async () => {
    await api.deleteShieldKeys();
    store.set(shieldMeAtom, { ...(store.get(shieldMeAtom) ?? { history: [], logins: 1 }), key: null });
    await forget('off');
  });

let lastId = store.get(myIdAtom);
store.sub(myIdAtom, () => {
  const id = store.get(myIdAtom);
  if (id === lastId) return;
  const was = lastId;
  lastId = id;
  if (was && was !== id) void forget('hidden');
});
