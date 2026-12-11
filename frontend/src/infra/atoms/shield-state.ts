import { atom } from 'jotai';

import { api, type ShieldConfig, type ShieldMe, type ShieldPasskey } from '@/infra/api';
import { myIdAtom } from '@/infra/atoms/auth-atoms';
import { onEvents } from '@/infra/events';
import { type LogoutWarning, logoutWarningFrom } from '@/infra/shield/unlock-logic';
import { store } from '@/infra/store';

export type ShieldState = 'hidden' | 'unsupported' | 'off' | 'locked' | 'ready';

export const shieldConfigAtom = atom<ShieldConfig | null>(null);
export const shieldMeAtom = atom<ShieldMe | null>(null);
export const shieldStateAtom = atom<ShieldState>('hidden');
export const logoutWarningAtom = atom(false);
export const shieldDmsAtom = atom((get) => {
  const config = get(shieldConfigAtom);
  const state = get(shieldStateAtom);
  return !!config?.enabled.dms && config.allowed && state !== 'hidden';
});

export const shieldOptinAtom = atom((get) => get(shieldDmsAtom) && !!get(shieldConfigAtom)?.enabled.optin);

export const shieldPasskeysOnAtom = atom((get) => {
  const config = get(shieldConfigAtom);
  return !!config?.enabled.keys && !!config.enabled.passkeys && !!config.allowed;
});
export const shieldLinkOnAtom = atom((get) => {
  const config = get(shieldConfigAtom);
  return !!config?.enabled.keys && !!config.enabled.link && !!config.allowed;
});
export const shieldUnlockOnAtom = atom((get) => get(shieldPasskeysOnAtom) || get(shieldLinkOnAtom));

export const shieldPasskeysAtom = atom<ShieldPasskey[] | null>(null);
export const unlockSheetAtom = atom(false);
export const logoutToastAtom = atom('');

let passkeysAsked: Promise<ShieldPasskey[] | null> | null = null;

export function loadShieldPasskeys(): Promise<ShieldPasskey[] | null> {
  if (!store.get(shieldPasskeysOnAtom)) {
    store.set(shieldPasskeysAtom, null);
    return Promise.resolve(null);
  }
  passkeysAsked ??= api
    .shieldPasskeys()
    .then((r) => {
      store.set(shieldPasskeysAtom, r.passkeys);
      return r.passkeys;
    })
    .catch(() => store.get(shieldPasskeysAtom))
    .finally(() => {
      passkeysAsked = null;
    });
  return passkeysAsked;
}

export const openUnlockSheet = () => {
  if (store.get(shieldUnlockOnAtom) && store.get(shieldStateAtom) === 'locked') store.set(unlockSheetAtom, true);
};

export const openWordsSheet = () => {
  if (store.get(shieldStateAtom) === 'locked') store.set(unlockSheetAtom, true);
};

export const closeUnlockSheet = () => store.set(unlockSheetAtom, false);

export const shieldSetupAtom = atom<{ reset: boolean } | null>(null);
export const shieldOfferAtom = atom<string | null>(null);

export const openShieldSetup = (reset = false) => {
  if (!store.get(shieldSetupAtom)) store.set(shieldSetupAtom, { reset });
};

export const closeShieldSetup = () => store.set(shieldSetupAtom, null);

const AUTO_KEY = 'shield:sheet-auto';

const autoOpened = (): string | null => {
  try {
    return globalThis.sessionStorage?.getItem(AUTO_KEY) ?? null;
  } catch {
    return null;
  }
};

const markAutoOpened = (id: string | null) => {
  try {
    if (id) globalThis.sessionStorage?.setItem(AUTO_KEY, id);
    else globalThis.sessionStorage?.removeItem(AUTO_KEY);
  } catch {}
};

store.sub(shieldStateAtom, () => {
  const id = store.get(myIdAtom);
  if (store.get(shieldStateAtom) !== 'locked') {
    if (store.get(shieldStateAtom) !== 'ready') closeUnlockSheet();
    return;
  }
  if (!id || autoOpened() === id || !store.get(shieldUnlockOnAtom) || globalThis.location?.pathname === '/link') return;
  markAutoOpened(id);
  openUnlockSheet();
});

onEvents((event) => {
  if (event.type === 'shield_unlock' && event.what === 'passkeys') void loadShieldPasskeys();
});

let bootedFor: string | null | undefined;

function boot() {
  const id = store.get(myIdAtom);
  if (id === bootedFor) return;
  const was = bootedFor;
  bootedFor = id;
  store.set(shieldPasskeysAtom, null);
  store.set(shieldOfferAtom, null);
  closeShieldSetup();
  if (!id) {
    if (was) markAutoOpened(null);
    store.set(unlockSheetAtom, false);
    store.set(shieldStateAtom, 'hidden');
    return;
  }
  void api
    .shieldConfig()
    .catch(() => null)
    .then(async (config) => {
      if (store.get(myIdAtom) !== id) return;
      store.set(shieldConfigAtom, config);
      if (!config?.enabled.keys || !config.allowed) {
        store.set(shieldStateAtom, 'hidden');
        return;
      }
      const { loadShield } = await import('@/infra/atoms/shield-atoms');
      await loadShield(config);
    })
    .catch(() => store.set(shieldStateAtom, 'hidden'));
}
store.sub(myIdAtom, boot);
boot();

export async function lastDeviceWarning(): Promise<boolean> {
  if (store.get(shieldStateAtom) !== 'ready') return false;
  try {
    const info = await api.shieldMe();
    store.set(shieldMeAtom, info);
    return info.logins <= 1;
  } catch {
    return false;
  }
}

export const logoutWarnKindAtom = atom<'last' | 'note'>('last');

export const PASSKEY_TOAST = 'next time, unlock with your passkey';

export async function logoutCheck(): Promise<LogoutWarning> {
  if (!store.get(shieldPasskeysOnAtom)) return (await lastDeviceWarning()) ? 'last' : 'none';
  return logoutWarning();
}

export async function logoutWarning(): Promise<LogoutWarning> {
  if (store.get(shieldStateAtom) !== 'ready') return 'none';
  const passkeysOn = store.get(shieldPasskeysOnAtom);
  try {
    const info = await api.shieldMe();
    store.set(shieldMeAtom, info);
    const passkeys = passkeysOn ? ((await loadShieldPasskeys()) ?? []).length : 0;
    return logoutWarningFrom({ ready: true, passkeysOn, passkeys, logins: info.logins });
  } catch {
    return 'none';
  }
}
