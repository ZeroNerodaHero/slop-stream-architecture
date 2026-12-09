import { atom } from 'jotai';

import { api, type ShieldConfig, type ShieldMe } from '@/infra/api';
import { myIdAtom } from '@/infra/atoms/auth-atoms';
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

let bootedFor: string | null | undefined;

function boot() {
  const id = store.get(myIdAtom);
  if (id === bootedFor) return;
  bootedFor = id;
  if (!id) {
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
