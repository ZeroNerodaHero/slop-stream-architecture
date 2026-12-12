import { atom } from 'jotai';

import { type GroupRoom, type GroupShield, messageOf } from '@/infra/api';
import { meAtom } from '@/infra/atoms/auth-atoms';
import { type ChatLine, type ChatRoom, type SealHooks, serverChat } from '@/infra/atoms/chat-atoms';
import { reloadRoom, roomAtom } from '@/infra/atoms/room-atoms';
import { askUnlockOnOpen, forgetUnlockAsk, shieldConfigAtom, shieldStateAtom } from '@/infra/atoms/shield-state';
import { type GroupHold, sealHoldOf } from '@/infra/composer-state';
import { onEvents } from '@/infra/events';
import type { GroupChange } from '@/infra/frames';
import { groupApi, type SealedLine } from '@/infra/shield/group-api';
import { store } from '@/infra/store';
import { reactionsOf } from '@/shared-components/reaction-list';

export type GroupKeysState = 'loading' | 'ready' | 'bad' | 'awaiting' | 'locked';
export type GroupKeys = { group: string; state: GroupKeysState; stuck: boolean };

export const groupKeysAtom = atom<GroupKeys | null>(null);
export const joinTickAtom = atom(0);
export const shieldGroupsOnAtom = atom((get) => {
  const config = get(shieldConfigAtom);
  return !!config?.enabled.groups && config.allowed && get(shieldStateAtom) === 'ready';
});

let cryptoLoad: Promise<typeof import('@/infra/shield/group-crypto')> | null = null;
export const groupCrypto = () =>
  (cryptoLoad ??= import('@/infra/shield/group-crypto').catch((err: unknown) => {
    cryptoLoad = null;
    throw err;
  }));
let mediaLoad: Promise<typeof import('@/infra/shield/media')> | null = null;
const mediaMod = () =>
  (mediaLoad ??= import('@/infra/shield/media').catch((err: unknown) => {
    mediaLoad = null;
    throw err;
  }));

const PAGE = 50;
const STUCK_MS = 10_000;

let current: string | null = null;
let loaded = new Set<string>();
let unsubs: (() => void)[] = [];
let stuckTimer: ReturnType<typeof setTimeout> | null = null;

export const isSealedLine = (x: unknown): x is SealedLine =>
  !!x &&
  typeof x === 'object' &&
  typeof (x as SealedLine).id === 'string' &&
  /^s\d+$/.test((x as SealedLine).id) &&
  ((x as SealedLine).from_id === null || typeof (x as SealedLine).from_id === 'string');

export function lineOf(s: SealedLine): ChatLine {
  return {
    id: s.id,
    from: s.from,
    fromId: s.from_id ?? undefined,
    text: '',
    streamer: false,
    verified: !!s.verified,
    groups: Array.isArray(s.groups) ? s.groups : [],
    avatar: typeof s.avatar === 'number' ? s.avatar : null,
    oauth_verified: s.oauth_verified,
    at: s.at,
    images: [],
    channel: s.channel,
    reactions: reactionsOf(s.reactions),
    sealed: s.sealed,
    lock: 'pending',
    embedHidden: !!s.embed_hidden
  };
}

export function setGroupKeys(group: string, state: GroupKeysState) {
  if (current !== group) return;
  const was = store.get(groupKeysAtom);
  store.set(groupKeysAtom, { group, state, stuck: was?.group === group ? was.stuck : false });
}

const chatOf = (): ChatRoom | null => (current ? serverChat(current) : null);

function holdOf(): GroupHold | null {
  const keys = store.get(groupKeysAtom);
  const shield = store.get(roomAtom)?.shield;
  if (!keys || !shield) return null;
  const state = store.get(shieldStateAtom);
  if (state !== 'ready') return state === 'off' ? 'setup' : state === 'locked' ? 'unlock' : 'unsupported';
  if (keys.state === 'loading') return 'loading';
  if (keys.state === 'bad') return 'bad';
  if (keys.state === 'awaiting' || keys.state === 'locked') return 'awaiting';
  if (shield.rotate_since != null) return keys.stuck ? 'stuck' : 'rotating';
  return null;
}

function showHold() {
  const chat = chatOf();
  if (!chat) return;
  const kind = holdOf();
  if (store.get(chat.sealHoldAtom)?.kind !== (kind ?? undefined)) store.set(chat.sealHoldAtom, sealHoldOf(kind));
  if (kind === 'unlock' && current) askUnlockOnOpen(`group:${current}`);
}

function watchStuck(shield: GroupShield | null | undefined) {
  if (!current) return;
  const keys = store.get(groupKeysAtom);
  if (!shield || shield.rotate_since == null) {
    if (stuckTimer) clearTimeout(stuckTimer);
    stuckTimer = null;
    if (keys?.stuck) store.set(groupKeysAtom, { ...keys, stuck: false });
    return;
  }
  if (stuckTimer || keys?.stuck) return;
  const group = current;
  stuckTimer = setTimeout(() => {
    stuckTimer = null;
    const now = store.get(groupKeysAtom);
    if (current === group && now && store.get(roomAtom)?.shield?.rotate_since != null) store.set(groupKeysAtom, { ...now, stuck: true });
  }, STUCK_MS);
}

function mediaPlace(group: string) {
  return `group:${group}`;
}

function hooksFor(group: string): SealHooks {
  const chat = serverChat(group);
  return {
    send: (channel, text, reply, taken) =>
      groupCrypto()
        .then((m) => m.send(group, channel, text, reply, taken))
        .catch((err: unknown) => messageOf(err)),
    older: async (channel, before) => {
      const page = await groupApi.lines(group, channel, { before, limit: PAGE });
      const lines = page.lines.filter(isSealedLine).map(lineOf);
      void openLines(group, lines);
      return { lines, next: page.next };
    },
    react: (channel, line, emoji, on) => {
      groupApi
        .react(group, channel, line.id, emoji, on)
        .then((r) => chat.patchLine(channel, line.id, (l) => ({ ...l, reactions: reactionsOf(r.reactions) })))
        .catch((err: unknown) => chat.showNotice(messageOf(err)));
    },
    sealing: () => {
      if (!store.get(shieldConfigAtom)?.enabled.media) return null;
      const place = mediaPlace(group);
      return {
        picture: (file, onProgress) => mediaMod().then((m) => m.sealPicture(file, place, onProgress)),
        video: (file, onProgress) => mediaMod().then((m) => m.sealVideo(file, place, onProgress)),
        voice: (blob, durationMs, peaks, onProgress) => mediaMod().then((m) => m.sealVoice(blob, durationMs, peaks, place, onProgress))
      };
    }
  };
}

export function openLines(group: string, lines: ChatLine[]): Promise<void> {
  if (lines.length === 0) return Promise.resolve();
  return groupCrypto()
    .then((m) => m.openLines(group, lines))
    .catch(() => undefined);
}

export function openShown(group: string) {
  if (current !== group) return;
  const lines = store.get(serverChat(group).linesAtom).filter((l) => l.sealed && l.lock !== 'ok' && l.lock !== 'bad' && l.lock !== 'update');
  void openLines(group, lines);
}

async function loadChannel(group: string, channel: string) {
  if (!channel || loaded.has(channel)) return;
  loaded.add(channel);
  try {
    const page = await groupApi.lines(group, channel, { limit: PAGE });
    if (current !== group) return;
    const lines = page.lines.filter(isSealedLine).map(lineOf);
    serverChat(group).putSealed(channel, lines, page.next);
    void openLines(group, lines);
  } catch {
    loaded.delete(channel);
  }
}

function enter(room: GroupRoom) {
  const group = room.name;
  current = group;
  loaded = new Set();
  const chat = serverChat(group);
  chat.seal = hooksFor(group);
  store.set(chat.sealedAtom, true);
  store.set(groupKeysAtom, { group, state: 'loading', stuck: false });
  unsubs = [
    store.sub(chat.channelAtom, () => {
      void loadChannel(group, store.get(chat.channelAtom));
      openShown(group);
    }),
    store.sub(groupKeysAtom, showHold),
    store.sub(shieldStateAtom, () => {
      showHold();
      if (store.get(shieldStateAtom) === 'ready') void groupCrypto().then((m) => m.load(group));
    })
  ];
  void loadChannel(group, store.get(chat.channelAtom));
  showHold();
  watchStuck(room.shield);
  void groupCrypto().then((m) => m.load(group));
}

function leave() {
  const group = current;
  if (!group) return;
  for (const off of unsubs) off();
  unsubs = [];
  if (stuckTimer) clearTimeout(stuckTimer);
  stuckTimer = null;
  const chat = serverChat(group);
  chat.seal = null;
  store.set(chat.sealedAtom, false);
  store.set(chat.sealHoldAtom, null);
  forgetUnlockAsk(`group:${group}`);
  current = null;
  store.set(groupKeysAtom, null);
  void cryptoLoad?.then((m) => m.close());
}

function sync() {
  const room = store.get(roomAtom);
  const shield = room?.mine && room.shield ? room.shield : null;
  if (!room || !shield) {
    leave();
    return;
  }
  if (current !== room.name) {
    leave();
    enter(room);
    return;
  }
  watchStuck(shield);
  showHold();
}

function patchShield(group: string, patch: Partial<GroupShield>) {
  const room = store.get(roomAtom);
  if (!room || room.name !== group || !room.shield) return;
  store.set(roomAtom, { ...room, shield: { ...room.shield, ...patch } });
}

const REASONS = ['remove', 'leave', 'ban', 'manual', 'keys-reset'];

function onFact(group: string, change: GroupChange) {
  const chat = serverChat(group);
  const me = store.get(meAtom);
  switch (change.what) {
    case 'sealed': {
      if (!isSealedLine(change.line)) return;
      const line = lineOf(change.line);
      chat.addSealed(change.channel, line);
      void openLines(group, [line]);
      return;
    }
    case 'sealed_delete':
      chat.removeLine(change.id, change.channel);
      return;
    case 'sealed_react':
      chat.applyReact(change.channel, change.id, change.emoji, change.who, change.on);
      return;
    case 'sealed_embed':
      chat.patchLine(change.channel, change.id, (l) => ({ ...l, embedHidden: change.hidden, embed: change.hidden ? null : l.embed }));
      return;
    case 'epoch':
      patchShield(group, { epoch: change.epoch, rotate_since: null });
      void groupCrypto().then((m) => m.load(group, true));
      return;
    case 'rotate': {
      patchShield(group, { rotate_since: change.since ?? Date.now() });
      const reason = REASONS.includes(change.reason) ? change.reason : 'remove';
      void groupCrypto().then((m) => m.rotateSoon(group, reason));
      return;
    }
    case 'wrapped':
      if (me && change.who.includes(me)) void groupCrypto().then((m) => m.load(group));
      return;
    case 'keepers': {
      const room = store.get(roomAtom);
      patchShield(group, { keepers: change.keepers, keeper: !!room?.owner || (!!me && change.keepers.includes(me)) });
      return;
    }
    case 'join_request':
      store.set(joinTickAtom, store.get(joinTickAtom) + 1);
      return;
    case 'join_handled':
      store.set(joinTickAtom, store.get(joinTickAtom) + 1);
      if (change.approved) void groupCrypto().then((m) => m.wrapPendingSoon(group));
      return;
    case 'keys_pending':
    case 'joined':
      void groupCrypto().then((m) => m.wrapPendingSoon(group));
      return;
    default:
      return;
  }
}

store.sub(roomAtom, sync);
sync();

onEvents((event) => {
  if (event.type !== 'group' || !current || event.group !== current) return;
  onFact(current, event);
});

export function makePrivate(group: string, keepers: string[]): Promise<string | null> {
  return groupCrypto()
    .then((m) => m.flip(group, keepers))
    .then(async (error) => {
      if (!error) await reloadRoom();
      return error;
    })
    .catch((err: unknown) => messageOf(err));
}

export function approveJoin(group: string, name: string, kid: string | null): Promise<string | null> {
  return groupCrypto()
    .then((m) => m.approve(group, name, kid))
    .catch((err: unknown) => messageOf(err));
}
