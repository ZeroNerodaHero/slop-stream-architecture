import { api, ApiError, type ShieldLinkView } from '@/infra/api';
import { eventsPhaseAtom, onEvents } from '@/infra/events';
import { store } from '@/infra/store';

export const POLL_MS = 2000;
const LOST_AFTER = 3;

export type LinkStop = 'expired' | 'used' | 'self' | 'mismatch' | 'cancel' | 'network' | 'stale' | 'bad';

export const LINK_STOP_WORDS: Record<LinkStop, string> = {
  expired: 'code expired',
  used: 'already used',
  self: 'scan this with your other device',
  mismatch: 'stopped. nothing was shared',
  cancel: 'stopped. nothing was shared',
  network: 'network lost',
  stale: 'this link has old keys',
  bad: 'stopped. nothing was shared'
};

export const stopOf = (err: unknown): LinkStop => {
  if (err instanceof ApiError) {
    if (err.status === 404) return 'expired';
    if (err.status === 409 && err.message === 'already used') return 'used';
    if (err.status === 409 && err.message === 'scan this with your other device') return 'self';
    if (err.status === 409) return 'mismatch';
    return 'bad';
  }
  return 'network';
};

export const goneOf = (view: ShieldLinkView): LinkStop => {
  if (view.reason === 'mismatch' || view.reason === 'commit') return 'mismatch';
  if (view.reason === 'cancel' || view.reason === 'fails') return 'cancel';
  return 'expired';
};

export function watchLink(id: string, onView: (view: ShieldLinkView) => void, onLost: () => void): () => void {
  let stopped = false;
  let asking = false;
  let misses = 0;
  const ask = async () => {
    if (stopped || asking) return;
    asking = true;
    try {
      const view = await api.shieldLink(id);
      misses = 0;
      if (!stopped) onView(view);
    } catch (err) {
      if (stopped) return;
      if (err instanceof ApiError && err.status === 404) onView({ state: 'gone', reason: 'expired' });
      else if (++misses >= LOST_AFTER) onLost();
    } finally {
      asking = false;
    }
  };
  const off = onEvents((event) => {
    if (event.type === 'shield_link' && event.link_id === id) void ask();
  });
  const timer = setInterval(() => {
    if (store.get(eventsPhaseAtom) !== 'open') void ask();
  }, POLL_MS);
  void ask();
  return () => {
    stopped = true;
    off();
    clearInterval(timer);
  };
}

export const secondsLeft = (expiresMs: number, now: number): number => Math.max(0, Math.ceil((expiresMs - now) / 1000));

export const clock = (secs: number): string => `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`;
