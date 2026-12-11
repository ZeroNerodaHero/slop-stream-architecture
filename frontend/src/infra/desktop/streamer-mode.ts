import { invoke } from '@tauri-apps/api/core';
import { atom } from 'jotai';

import { store } from '@/infra/store';
import { inTauri } from '@/infra/update-check';

export const streamerModeAtom = atom<boolean | null>(null);

async function read(): Promise<boolean | null> {
  try {
    return (await invoke<boolean>('get_streamer_mode')) === true;
  } catch {
    return null;
  }
}

export async function loadStreamerMode(): Promise<void> {
  if (!inTauri()) return;
  store.set(streamerModeAtom, await read());
}

export async function setStreamerMode(enabled: boolean): Promise<void> {
  if (!inTauri() || store.get(streamerModeAtom) === null) return;
  store.set(streamerModeAtom, enabled);
  try {
    await invoke('set_streamer_mode', { enabled });
  } catch {
    store.set(streamerModeAtom, await read());
  }
}
