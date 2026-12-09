import { atom } from 'jotai';

import { api, type DmCallAnswer, type GroupRoom, messageOf } from '@/infra/api';
import { meAtom } from '@/infra/atoms/auth-atoms';
import { dmsAtom, showDmNotice } from '@/infra/atoms/dm-atoms';
import { followingAtom } from '@/infra/atoms/follow-atoms';
import { voiceCallAtom } from '@/infra/atoms/voice-state';
import { BRIEF_MS, briefPhase, callExit, type DmCallPhase, inCallRoom, RING_MS } from '@/infra/dm-call';
import { onEvents } from '@/infra/events';
import type { CallChange } from '@/infra/frames';
import { store } from '@/infra/store';

export interface DmCall {
  id: string;
  peer: string;
  server: string;
  channel: string;
  phase: DmCallPhase;
  since: number | null;
}

export interface DmRing {
  id: string;
  from: string;
  avatar: number | null;
  server: string;
  channel: string;
}

export const dmCallAtom = atom<DmCall | null>(null);
export const dmRingAtom = atom<DmRing | null>(null);
export const dmCallBusyAtom = atom(false);

let ringTimer: ReturnType<typeof setTimeout> | null = null;
let briefTimer: ReturnType<typeof setTimeout> | null = null;
let lastId = '';

const voice = () => import('@/infra/atoms/voice-atoms');

function avatarOf(name: string): number | null {
  return store.get(dmsAtom).find((d) => d.name === name)?.avatar ?? store.get(followingAtom)?.find((f) => f.name === name)?.avatar ?? null;
}

export function dmCallRoom(call: Pick<DmCall, 'server' | 'channel' | 'peer'>, me: string, myAvatar: number | null): GroupRoom {
  return {
    name: call.server,
    badge: '',
    color: '',
    about: '',
    members: 2,
    mine: true,
    owner: false,
    icon: null,
    banner: null,
    perms: { appearance: false, roles: false, channels: false, kick: false, ban: false },
    roles: [],
    channels: [{ name: call.channel, about: '', can_delete: false, kind: 'voice' }],
    roster: [
      { name: me, owner: false, roles: [], avatar: myAvatar },
      { name: call.peer, owner: false, roles: [], avatar: avatarOf(call.peer) }
    ]
  };
}

function inRoom(call: Pick<DmCall, 'server'>): boolean {
  return inCallRoom(call.server, store.get(voiceCallAtom));
}

function setCall(next: DmCall | null) {
  if (briefTimer) clearTimeout(briefTimer);
  briefTimer = null;
  if (next) lastId = next.id;
  store.set(dmCallAtom, next);
}

function brief(call: DmCall, phase: 'declined' | 'no answer') {
  setCall({ ...call, phase });
  briefTimer = setTimeout(() => {
    briefTimer = null;
    if (store.get(dmCallAtom)?.id === call.id) store.set(dmCallAtom, null);
  }, BRIEF_MS);
}

async function enter(answer: DmCallAnswer, phase: DmCallPhase): Promise<void> {
  const me = store.get(meAtom);
  if (!me) return;
  const { joinVoice } = await voice();
  const joined = joinVoice(answer.server, answer.channel, me);
  setCall({ id: answer.id, peer: answer.peer, server: answer.server, channel: answer.channel, phase, since: phase === 'live' ? Date.now() : null });
  await joined;
}

export async function startDmCall(peer: string): Promise<void> {
  if (store.get(dmCallBusyAtom)) return;
  store.set(dmCallBusyAtom, true);
  try {
    const { TAB } = await voice();
    const answer = await api.startDmCall(peer, TAB);
    if (store.get(dmRingAtom)?.id === answer.id) stopRing();
    await enter(answer, answer.state === 'accepted' ? 'live' : 'calling');
  } catch (err) {
    showDmNotice(messageOf(err));
  } finally {
    store.set(dmCallBusyAtom, false);
  }
}

export async function acceptDmCall(): Promise<void> {
  const ring = store.get(dmRingAtom);
  if (!ring) return;
  stopRing();
  try {
    const { TAB } = await voice();
    const answer = await api.acceptDmCall(ring.from, ring.id, TAB);
    await enter(answer, 'live');
  } catch (err) {
    showDmNotice(messageOf(err));
  }
}

export function declineDmCall(): void {
  const ring = store.get(dmRingAtom);
  if (!ring) return;
  stopRing();
  api.declineDmCall(ring.from, ring.id).catch(() => undefined);
}

export function endDmCall(): void {
  const call = store.get(dmCallAtom);
  if (!call) return;
  setCall(null);
  lastId = '';
  if (briefPhase(call.phase)) return;
  api.endDmCall(call.peer, call.id).catch(() => undefined);
  if (inRoom(call)) void voice().then((v) => v.leaveVoice());
}

function ring(change: CallChange & { what: 'ringing' }, from: string) {
  const call = store.get(dmCallAtom);
  if (call && call.peer === from && !briefPhase(call.phase)) return;
  if (ringTimer) clearTimeout(ringTimer);
  store.set(dmRingAtom, { id: change.id, from, avatar: change.avatar ?? avatarOf(from), server: change.server, channel: change.channel });
  ringTimer = setTimeout(
    () => {
      if (store.get(dmRingAtom)?.id === change.id) stopRing();
    },
    Math.min(RING_MS, Math.max(1, change.ring) * 1000)
  );
  startTone();
}

function stopRing() {
  if (ringTimer) clearTimeout(ringTimer);
  ringTimer = null;
  store.set(dmRingAtom, null);
  stopTone();
}

function over(id: string, what: 'declined' | 'missed' | 'ended', peer: string, server: string, channel: string, caller: boolean) {
  if (store.get(dmRingAtom)?.id === id) stopRing();
  const call = store.get(dmCallAtom);
  const ours = call?.id === id ? call : lastId === id ? { id, peer, server, channel, phase: 'calling' as const, since: null } : null;
  if (!ours) return;
  const was = inRoom(ours);
  if (caller && what !== 'ended' && ours.phase !== 'live') brief(ours, what === 'declined' ? 'declined' : 'no answer');
  else if (call?.id === id) setCall(null);
  if (was) void voice().then((v) => v.leaveVoice());
}

onEvents((event) => {
  if (event.type !== 'call') return;
  const me = store.get(meAtom);
  if (!me || (event.caller !== me && event.callee !== me)) return;
  const peer = event.caller === me ? event.callee : event.caller;
  const caller = event.caller === me;
  switch (event.what) {
    case 'ringing':
      if (!caller) ring(event, peer);
      break;
    case 'accepted': {
      if (store.get(dmRingAtom)?.id === event.id) stopRing();
      const call = store.get(dmCallAtom);
      if (call?.id === event.id && call.phase === 'calling') setCall({ ...call, phase: 'live', since: Date.now() });
      break;
    }
    case 'declined':
    case 'missed':
    case 'ended':
      over(event.id, event.what, peer, event.server, event.channel, caller);
      break;
    default:
      break;
  }
});

store.sub(voiceCallAtom, () => {
  const call = store.get(dmCallAtom);
  if (!call) return;
  const exit = callExit(call, store.get(voiceCallAtom));
  if (!exit) return;
  if (exit.notice) showDmNotice(exit.notice);
  setCall(null);
  if (exit.forget) lastId = '';
  if (exit.end) api.endDmCall(call.peer, call.id).catch(() => undefined);
  if (exit.leave) {
    void voice().then((v) => {
      const now = store.get(voiceCallAtom);
      if (now.phase === 'failed' && now.server === call.server) v.leaveVoice();
    });
  }
});

store.sub(meAtom, () => {
  stopRing();
  setCall(null);
});

let tone: ReturnType<typeof setInterval> | null = null;
const TONE_EVERY_MS = 2000;

function startTone() {
  if (tone) return;
  const ring = () => {
    if (store.get(dmRingAtom)) void import('@/infra/sounds').then((sounds) => sounds.playSound('notification'));
  };
  tone = setInterval(ring, TONE_EVERY_MS);
  ring();
}

function stopTone() {
  if (!tone) return;
  clearInterval(tone);
  tone = null;
}
