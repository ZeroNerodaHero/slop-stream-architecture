import { atom } from 'jotai';

import { api, type ShieldConfig, type ShieldMe } from '@/infra/api';
import { store } from '@/infra/store';

export type ShieldState = 'hidden' | 'unsupported' | 'off' | 'locked' | 'ready';

export const shieldConfigAtom = atom<ShieldConfig | null>(null);
export const shieldMeAtom = atom<ShieldMe | null>(null);
export const shieldStateAtom = atom<ShieldState>('hidden');
export const logoutWarningAtom = atom(false);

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
