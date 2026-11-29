import { atom } from 'jotai';

import { type DestinationPlatform, destinationStartUrl } from '@/infra/api';
import {
  ackOf,
  type Handback,
  type HandbackAck,
  HANDBACK_CHANNEL,
  HANDBACK_MARK,
  handbackOf,
  type Landing,
  landingOf,
  markFresh,
  wordsOf
} from '@/infra/destination-handback';
import { queryClient } from '@/infra/query-client';
import { store } from '@/infra/store';
import { inTauri } from '@/infra/update-check';

export type Linkable = Exclude<DestinationPlatform, 'custom'>;

export const connectingAtom = atom<Linkable | null>(null);
export const connectWordsAtom = atom<{ words: string; n: number } | null>(null);

const POLL_MS = 500;
const ACK_MS = 1500;
const TARGET = 'destination-connect';
const KEY = ['destinations'];

let listening = false;
let popup: Window | null = null;
let poll: ReturnType<typeof setInterval> | undefined;
const seen = new Set<string>();

function openChannel(): BroadcastChannel | null {
  return typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(HANDBACK_CHANNEL);
}

function setMark(on: boolean): void {
  try {
    if (on) localStorage.setItem(HANDBACK_MARK, String(Date.now()));
    else localStorage.removeItem(HANDBACK_MARK);
  } catch {
    return;
  }
}

function readMark(): string | null {
  try {
    return localStorage.getItem(HANDBACK_MARK);
  } catch {
    return null;
  }
}

function stopWaiting(): void {
  if (poll !== undefined) clearInterval(poll);
  poll = undefined;
  popup = null;
  store.set(connectingAtom, null);
}

function land(m: Handback): void {
  if (seen.has(m.id)) return;
  seen.add(m.id);
  setMark(false);
  stopWaiting();
  store.set(connectWordsAtom, { words: wordsOf(m), n: (store.get(connectWordsAtom)?.n ?? 0) + 1 });
  void queryClient.invalidateQueries({ queryKey: KEY });
}

export function listenForConnect(): void {
  if (listening || typeof window === 'undefined') return;
  listening = true;
  const channel = openChannel();
  if (channel) {
    channel.onmessage = (e: MessageEvent) => {
      const m = handbackOf(e.data);
      if (!m) return;
      const ack: HandbackAck = { kind: 'ack', id: m.id };
      channel.postMessage(ack);
      land(m);
    };
  }
  window.addEventListener('message', (e) => {
    if (e.origin !== location.origin || !popup || e.source !== popup) return;
    const m = handbackOf(e.data);
    if (!m) return;
    const ack: HandbackAck = { kind: 'ack', id: m.id };
    popup.postMessage(ack, location.origin);
    land(m);
  });
}

export function openConnect(platform: Linkable): void {
  const url = destinationStartUrl(platform);
  if (inTauri()) {
    location.assign(url);
    return;
  }
  listenForConnect();
  setMark(true);
  const win = window.open(url, TARGET);
  if (!win) {
    setMark(false);
    location.assign(url);
    return;
  }
  if (poll !== undefined) clearInterval(poll);
  popup = win;
  store.set(connectingAtom, platform);
  poll = setInterval(() => {
    if (!win.closed) return;
    stopWaiting();
    void queryClient.invalidateQueries({ queryKey: KEY });
  }, POLL_MS);
}

export function connectLanding(): Landing | null {
  const landing = landingOf(location.pathname, location.search);
  if (!landing) return null;
  return markFresh(readMark(), Date.now()) ? landing : null;
}

export function handBack(landing: Landing): Promise<boolean> {
  return new Promise((resolve) => {
    const id = crypto.randomUUID();
    const msg: Handback = { kind: 'result', id, ...landing };
    const channel = openChannel();
    const opener = window.opener as Window | null;
    let finished = false;
    const onMessage = (e: MessageEvent) => {
      if (e.origin === location.origin && opener && e.source === opener && ackOf(e.data, id)) finish(true);
    };
    const timer = setTimeout(() => finish(false), ACK_MS);
    function finish(acked: boolean) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      channel?.close();
      window.removeEventListener('message', onMessage);
      setMark(false);
      resolve(acked);
    }
    if (channel) channel.onmessage = (e: MessageEvent) => ackOf(e.data, id) && finish(true);
    window.addEventListener('message', onMessage);
    channel?.postMessage(msg);
    if (opener && opener !== window) {
      try {
        opener.postMessage(msg, location.origin);
      } catch {
        return;
      }
    }
  });
}
