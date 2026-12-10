import { atom } from 'jotai';

import { api, ApiError, type ShieldConfig, type ShieldMe } from '@/infra/api';
import { meAtom, myIdAtom } from '@/infra/atoms/auth-atoms';
import { b64u } from '@/infra/shield/codec';
import { forgetBooks } from '@/infra/shield/dm-store';
import { derive, publicOf, toWire } from '@/infra/shield/keys';
import { keepSelf, loadSelf, type SelfRecord, signerOf, storageKind, wipe } from '@/infra/shield/keystore';
import { normalize, validate } from '@/infra/shield/phrase';
import { unlockPlan } from '@/infra/shield/unlock';
import type { Signer } from '@/infra/shield/primitives';
import { shieldConfigAtom, shieldMeAtom, type ShieldState, shieldStateAtom } from '@/infra/atoms/shield-state';
import { store } from '@/infra/store';

export const shieldStorageAtom = atom<'device' | 'basic' | null>(null);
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

const useWords = async (phrase: string, expectKid: string | null): Promise<'ok' | 'bad' | 'mismatch'> => {
  const myId = store.get(myIdAtom);
  if (!myId || !validate(phrase)) return 'bad';
  const keys = derive(normalize(phrase), myId);
  try {
    const kid = b64u.encode(keys.kid);
    if (expectKid && kid !== expectKid) return 'mismatch';
    const plan = unlockPlan(kid, store.get(shieldMeAtom)?.key, Date.now());
    if (plan.put) {
      const { user_id: _drop, ...body } = toWire(publicOf(keys, myId, plan.createdMs));
      const answer = await api.putShieldKeys(body);
      store.set(shieldMeAtom, { ...(store.get(shieldMeAtom) ?? { history: [], logins: 1 }), key: answer.key });
    }
    const record = await keepSelf(keys, myId, plan.createdMs);
    await setReady(record);
    return 'ok';
  } finally {
    keys.seed.fill(0);
    keys.xsk.fill(0);
    keys.edSeed.fill(0);
    keys.cacheKey.fill(0);
  }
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
