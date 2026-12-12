import { atom } from 'jotai';

import { api, type LoginPasskey, type ShieldConfig, type ShieldMe, type ShieldPasskey } from '@/infra/api';
import { myIdAtom } from '@/infra/atoms/auth-atoms';
import { onEvents } from '@/infra/events';
import { askOnOpen, autoOpenSheet, type LogoutWarning, logoutWarningFrom } from '@/infra/shield/unlock-logic';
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
export const passkeyLoginOnAtom = atom((get) => {
  const config = get(shieldConfigAtom);
  return !!config?.enabled.passkey_login && !!config.allowed;
});

export const shieldPasskeysAtom = atom<ShieldPasskey[] | null>(null);
export const loginPasskeysAtom = atom<LoginPasskey[] | null>(null);

let loginsAsked: Promise<LoginPasskey[] | null> | null = null;

export function loadLoginPasskeys(): Promise<LoginPasskey[] | null> {
  if (!store.get(passkeyLoginOnAtom)) {
    store.set(loginPasskeysAtom, null);
    return Promise.resolve(null);
  }
  loginsAsked ??= api
    .loginPasskeys()
    .then((r) => {
      store.set(loginPasskeysAtom, r.passkeys);
      return r.passkeys;
    })
    .catch(() => store.get(loginPasskeysAtom))
    .finally(() => {
      loginsAsked = null;
    });
  return loginsAsked;
}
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
  const state = store.get(shieldStateAtom);
  if (state !== 'locked') {
    if (state !== 'ready') closeUnlockSheet();
    return;
  }
  const auto = {
    state,
    id: store.get(myIdAtom),
    opened: autoOpened(),
    unlockOn: store.get(shieldUnlockOnAtom),
    path: globalThis.location?.pathname,
    passkeyLogin: store.get(passkeyLoginOnAtom)
  };
  if (!autoOpenSheet(auto)) return;
  markAutoOpened(auto.id);
  openUnlockSheet();
});

let askedFor: string | null = null;

export const askUnlockOnOpen = (chat: string | null) => {
  const ask = {
    passkeyLogin: store.get(passkeyLoginOnAtom),
    unlockOn: store.get(shieldUnlockOnAtom),
    state: store.get(shieldStateAtom),
    chat,
    asked: askedFor
  };
  if (!askOnOpen(ask)) return;
  askedFor = ask.chat;
  openUnlockSheet();
};

export const forgetUnlockAsk = (chat: string) => {
  if (askedFor === chat) askedFor = null;
};

export const promptUnlock = () => {
  if (store.get(passkeyLoginOnAtom)) openUnlockSheet();
};

onEvents((event) => {
  if (event.type !== 'shield_unlock' || event.what !== 'passkeys') return;
  void loadShieldPasskeys();
  void loadLoginPasskeys();
});

let bootedFor: string | null | undefined;
let booting: Promise<void> = Promise.resolve();

export const shieldBooted = (): Promise<void> => booting;

function boot() {
  const id = store.get(myIdAtom);
  if (id === bootedFor) return;
  const was = bootedFor;
  bootedFor = id;
  askedFor = null;
  store.set(shieldPasskeysAtom, null);
  store.set(loginPasskeysAtom, null);
  store.set(shieldOfferAtom, null);
  closeShieldSetup();
  if (!id) {
    if (was) markAutoOpened(null);
    store.set(unlockSheetAtom, false);
    store.set(shieldStateAtom, 'hidden');
    booting = Promise.resolve();
    return;
  }
  booting = api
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
