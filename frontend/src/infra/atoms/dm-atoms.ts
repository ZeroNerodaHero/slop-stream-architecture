import { atom } from 'jotai';

import { api, ApiError, type DmKeys, type DmLine, type DmShield, type DmShieldPending, messageOf, type ShieldKey } from '@/infra/api';
import { meAtom } from '@/infra/atoms/auth-atoms';
import { shieldConfigAtom, shieldDmsAtom, shieldStateAtom, unlockSheetAtom } from '@/infra/atoms/shield-state';
import { keepDmWindow, keptDmWindow } from '@/infra/atoms/chat-layout-atoms';
import { followingAtom } from '@/infra/atoms/follow-atoms';
import type { Presence } from '@/infra/atoms/presence-atoms';
import { Attachments, type Sealing, wordsOf } from '@/infra/chat-attach';
import { audioOf, type ChatAudio } from '@/infra/chat-audio';
import { trimBlankLines } from '@/infra/code-text';
import { clampWords, type DmPrompt, FLASH_MS } from '@/infra/composer-state';
import { type ChatVideo, videoOf } from '@/infra/chat-video';
import { callMarkOf } from '@/infra/dm-call';
import { encodeEmotes } from '@/infra/emotes';
import { isMyPlaintext, isNotice, NO_MEDIA, pendingFromFrame, plainHere, type SealedState, sendRoute, type ShieldReqFrame, withoutLines } from '@/infra/shield/dm-logic';
import { type LinkEmbed, linkEmbedOf } from '@/infra/link-embed';
import { type Mascot, MASCOT_WORDS, mascotOf } from '@/infra/mascot';
import { onEvents } from '@/infra/events';
import { store } from '@/infra/store';
import { applyReaction, type Reaction, reacted, reactionsOf } from '@/shared-components/reaction-list';

export interface Dm {
  id: string;
  name: string;
  avatar: number | null;
  verified: boolean;
  bio: string;
  presence: Presence;
  unread: number;
  last?: DmLine;
  shieldOn?: boolean;
}

export type Person = Omit<Dm, 'unread'>;

export interface Thread {
  lines: DmLine[];
  loaded: boolean;
  start: boolean;
  shield?: DmShield;
  keys?: DmKeys;
  keysChanged?: boolean;
  verified?: boolean;
  flagged?: boolean;
}

const PAGE = 50;
const NOTICE_MS = FLASH_MS;
const PROMPT_MS = 8000;

let sealing: Promise<typeof import('@/infra/shield/dm-crypto')> | null = null;
const sealer = () => (sealing ??= import('@/infra/shield/dm-crypto').catch((err: unknown) => {
  sealing = null;
  throw err;
}));
const loadShield = () => import('@/infra/atoms/shield-atoms').then((m) => m.loadShield());
let mediaLoad: Promise<typeof import('@/infra/shield/media')> | null = null;
const mediaMod = () => (mediaLoad ??= import('@/infra/shield/media').catch((err: unknown) => {
  mediaLoad = null;
  throw err;
}));

export type SealedParts = { images: unknown[]; video: unknown; audio: unknown };

export const shieldMediaAtom = atom((get) => get(shieldDmsAtom) && !!get(shieldConfigAtom)?.enabled.media);

const RESEND = 'attach that again';

export const dmsAtom = atom<Dm[]>([]);
export const shieldedDmsAtom = atom((get) => get(dmsAtom).filter((d) => d.shieldOn));
export const dmActiveAtom = atom<string | null>(null);
export const dmOpenAtom = atom(false);
export const dmThreadsAtom = atom<Record<string, Thread>>({});
export interface DmNotice {
  words: string;
  at: number;
  retry?: () => void;
}

export const dmNoticeAtom = atom<DmNotice | null>(null);
export const dmPromptAtom = atom<Record<string, DmPrompt>>({});

export const dmResultsAtom = atom<{ name: string; query: string; lines: DmLine[] } | null>(null);
export const dmJumpAtom = atom<{ name: string; id: number; n: number } | null>(null);
let jumps = 0;
let asks = 0;

let restoredFor: string | null = null;

const loading = new Set<string>();
let noticeTimer: ReturnType<typeof setTimeout> | null = null;

export function find(name: string): Dm | undefined {
  return store.get(dmsAtom).find((d) => d.name === name);
}

function upsert(person: Person, unread?: number) {
  const dms = store.get(dmsAtom);
  const there = dms.find((d) => d.name === person.name);
  if (there)
    store.set(
      dmsAtom,
      dms.map((d) => (d.name === person.name ? { ...d, ...person, id: person.id || d.id, unread: unread ?? d.unread } : d))
    );
  else store.set(dmsAtom, [...dms, { ...person, unread: unread ?? 0 }]);
}

function setUnread(name: string, unread: number) {
  const dms = store.get(dmsAtom);
  if (dms.some((d) => d.name === name && d.unread !== unread))
    store.set(
      dmsAtom,
      dms.map((d) => (d.name === name ? { ...d, unread } : d))
    );
}

function personFor(name: string): Person {
  const row = store.get(followingAtom)?.find((f) => f.name === name);
  return row
    ? { id: '', name, avatar: row.avatar, verified: row.verified, bio: row.bio, presence: row.presence }
    : { id: '', name, avatar: null, verified: true, bio: '', presence: 'offline' };
}

function viewing(name: string): boolean {
  return store.get(dmOpenAtom) && store.get(dmActiveAtom) === name && document.visibilityState === 'visible';
}

export function openDm(person: Person) {
  upsert(person);
  store.set(dmActiveAtom, person.name);
  store.set(dmOpenAtom, true);
  void loadThread(person.name);
  markRead(person.name);
}

export function openDmWith(name: string) {
  openDm(find(name) ?? personFor(name));
}

export function selectDm(name: string) {
  if (!find(name)) return;
  store.set(dmActiveAtom, name);
  void loadThread(name);
  markRead(name);
}

export function removeDm(name: string) {
  const dms = store.get(dmsAtom);
  const at = dms.findIndex((d) => d.name === name);
  if (at < 0) return;
  const rest = dms.filter((d) => d.name !== name);
  store.set(dmsAtom, rest);
  if (store.get(dmActiveAtom) === name) store.set(dmActiveAtom, rest[Math.min(at, rest.length - 1)]?.name ?? null);
  if (store.get(dmResultsAtom)?.name === name) clearDmResults();
}

export function showDms() {
  store.set(dmOpenAtom, true);
  const active = store.get(dmActiveAtom) ?? store.get(dmsAtom)[0]?.name;
  if (active) selectDm(active);
}

export function hideDms() {
  store.set(dmOpenAtom, false);
}

export function pickDm() {
  store.set(dmActiveAtom, null);
}

export function closeAllDms() {
  restoredFor = null;
  store.set(dmsAtom, []);
  store.set(dmActiveAtom, null);
  store.set(dmOpenAtom, false);
  store.set(dmThreadsAtom, {});
  for (const attach of dmAttachments.values()) attach.clear();
  dmAttachments.clear();
  clearDmNotice();
  store.set(dmPromptAtom, {});
  store.set(dmResultsAtom, null);
  store.set(dmJumpAtom, null);
  loading.clear();
  void sealing?.then((s) => s.forgetKeys());
  asks++;
}

export async function loadDms(): Promise<void> {
  const me = store.get(meAtom);
  if (!me) return;
  let list;
  try {
    list = await api.dms();
  } catch {
    return;
  }
  if (store.get(meAtom) !== me) return;
  const have = store.get(dmsAtom);
  const fresh: Dm[] = list.map((t) => {
    const here = have.find((d) => d.name === t.name);
    return { id: t.id, name: t.name, avatar: t.avatar, verified: t.verified, bio: t.bio, presence: t.presence, unread: Math.max(t.unread, here?.unread ?? 0), last: t.last ? lineOf(t.last) : undefined, shieldOn: t.shield_on };
  });
  const names = new Set(fresh.map((d) => d.name));
  store.set(dmsAtom, [...fresh, ...have.filter((d) => !names.has(d.name))]);
  if (restoredFor !== me) restoreDmWindow(me);
  for (const d of fresh) if (d.last?.sealed) openLast(d.name, d.last);
}

function restoreDmWindow(me: string) {
  restoredFor = me;
  const kept = keptDmWindow(me);
  if (kept && !store.get(dmOpenAtom)) {
    if (kept.active && find(kept.active)) store.set(dmActiveAtom, kept.active);
    if (kept.open) showDms();
  }
  keepWindow();
}

function keepWindow() {
  const me = store.get(meAtom);
  if (!me || restoredFor !== me) return;
  keepDmWindow({ me, open: store.get(dmOpenAtom), active: store.get(dmActiveAtom) });
}
store.sub(dmOpenAtom, keepWindow);
store.sub(dmActiveAtom, keepWindow);

function setThread(name: string, next: (prev: Thread | undefined) => Thread) {
  const threads = store.get(dmThreadsAtom);
  store.set(dmThreadsAtom, { ...threads, [name]: next(threads[name]) });
}

export function patchThread(name: string, patch: Partial<Thread>) {
  const threads = store.get(dmThreadsAtom);
  const thread = threads[name];
  if (thread) store.set(dmThreadsAtom, { ...threads, [name]: { ...thread, ...patch } });
}

export function patchShield(name: string, patch: Partial<DmShield>) {
  const now = store.get(dmThreadsAtom)[name]?.shield;
  const next: DmShield = { ...(now ?? { on: false, by: null, at: null }), ...patch };
  if (next.on && next.pending) next.pending = null;
  patchThread(name, { shield: next });
  if (patch.on !== undefined) {
    const dms = store.get(dmsAtom);
    if (dms.some((d) => d.name === name && !!d.shieldOn !== patch.on)) store.set(dmsAtom, dms.map((d) => (d.name === name ? { ...d, shieldOn: patch.on } : d)));
  }
}

type RawLine = Omit<DmLine, 'images' | 'call' | 'embed' | 'kind' | 'mascot' | 'sealed' | 'notice' | 'lock'> & {
  images?: unknown;
  call?: unknown;
  embed?: unknown;
  kind?: unknown;
  mascot?: unknown;
  sealed?: unknown;
  notice?: unknown;
  embed_hidden?: unknown;
};

export function lineOf(line: RawLine): DmLine {
  const shielded = shieldedOf(line);
  return shielded ? { ...plainLineOf({ ...line, sealed: undefined, notice: undefined }), ...shielded } : plainLineOf(line);
}

function shieldedOf(line: RawLine): Partial<DmLine> | null {
  const notice = isNotice(line.notice) ? line.notice : null;
  const sealed = line.sealed && typeof line.sealed === 'object' && !Array.isArray(line.sealed) ? line.sealed : null;
  if (!notice && !sealed) return null;
  return {
    text: '',
    reply: null,
    ...(notice ? { notice } : {}),
    ...(sealed ? { sealed, lock: 'pending' as SealedState } : {}),
    ...(sealed && line.embed_hidden === true ? { embedHidden: true } : {})
  };
}

function plainLineOf(line: RawLine): DmLine {
  const images = Array.isArray(line.images) ? line.images.filter((id): id is string => typeof id === 'string' && id.length > 0) : [];
  const reply = line.reply && typeof line.reply === 'object' && typeof line.reply.id === 'number' ? line.reply : null;
  const video = videoOf(line.video);
  const audio = audioOf(line.audio);
  const mentions = Array.isArray(line.mentions) ? line.mentions.filter((m): m is string => typeof m === 'string') : [];
  const call = callMarkOf(line.call);
  const embed = linkEmbedOf(line.embed);
  const mascot = mascotOf(line.kind, line.mascot);
  const base = {
    id: line.id,
    from: line.from,
    text: mascot && !line.text ? MASCOT_WORDS : line.text,
    at: line.at,
    images,
    reply,
    ...(video ? { video } : {}),
    ...(audio ? { audio } : {}),
    ...(mentions.length > 0 ? { mentions } : {}),
    ...(call ? { call } : {}),
    ...(embed ? { embed } : {}),
    ...mascot
  };
  return 'reactions' in line ? { ...base, reactions: reactionsOf(line.reactions) } : base;
}

function merge(a: DmLine[], b: DmLine[]): DmLine[] {
  const byId = new Map<number, DmLine>();
  for (const line of a) byId.set(line.id, line);
  for (const line of b) {
    const had = byId.get(line.id);
    let next = line;
    if (had && line.reactions === undefined) next = { ...next, ...(had.reactions ? { reactions: had.reactions } : {}), ...(had.embed !== undefined ? { embed: had.embed } : {}) };
    if (had?.lock && had.lock !== 'pending' && line.lock === 'pending')
      next = { ...next, text: had.text, reply: had.reply, lock: had.lock, ...(had.mentions ? { mentions: had.mentions } : {}), ...(had.skew ? { skew: true } : {}) };
    byId.set(line.id, next);
  }
  return [...byId.values()].sort((x, y) => x.id - y.id);
}

export async function loadThread(name: string): Promise<void> {
  if (store.get(dmThreadsAtom)[name]?.loaded || loading.has(name)) return;
  await fetchThread(name);
}

async function fetchThread(name: string): Promise<void> {
  if (loading.has(name)) return;
  const me = store.get(meAtom);
  loading.add(name);
  try {
    const answer = await api.dmThread(name);
    const lines = answer.lines.map(lineOf);
    if (store.get(meAtom) !== me) return;
    setThread(name, (prev) => ({
      ...prev,
      lines: merge(prev?.lines ?? [], lines),
      loaded: true,
      start: lines.length < PAGE,
      ...(answer.shield ? { shield: answer.shield } : {}),
      ...(answer.keys ? { keys: answer.keys } : {})
    }));
    if (answer.keys) void checkPeerKey(name, answer.keys.them);
    openThread(name);
    if (viewing(name)) markRead(name);
  } catch (err) {
    showDmNotice(`could not load the chat: ${messageOf(err)}`);
  } finally {
    loading.delete(name);
  }
}

export async function loadOlderDm(name: string): Promise<boolean> {
  const thread = store.get(dmThreadsAtom)[name];
  const oldest = thread?.lines[0];
  if (!thread?.loaded || thread.start || !oldest || loading.has(name)) return false;
  const me = store.get(meAtom);
  loading.add(name);
  try {
    const lines = (await api.dmThread(name, oldest.id)).lines.map(lineOf);
    if (store.get(meAtom) !== me) return false;
    setThread(name, (prev) => ({ ...prev, lines: merge(lines, prev?.lines ?? []), loaded: true, start: lines.length < PAGE }));
    openThread(name);
    return lines.length > 0;
  } catch (err) {
    showDmNotice(`could not load older lines: ${messageOf(err)}`);
    return false;
  } finally {
    loading.delete(name);
  }
}

export function append(name: string, line: DmLine) {
  setThread(name, (prev) => ({ ...prev, lines: merge(prev?.lines ?? [], [line]), loaded: prev?.loaded ?? false, start: prev?.start ?? false }));
}

export async function sendMascot(name: string, mascot: Mascot): Promise<string | null> {
  try {
    const line = await api.mascotDm(name, mascot);
    append(name, lineOf(line));
    return null;
  } catch (err) {
    const error = messageOf(err);
    showDmNotice(error);
    return error;
  }
}

export async function sendDm(
  name: string,
  raw: string,
  images: string[] = [],
  reply: number | null = null,
  video: string | null = null,
  audio: string | null = null,
  parts: SealedParts | null = null
): Promise<string | null> {
  const text = trimBlankLines(raw);
  const plainMedia = images.length > 0 || !!video || !!audio;
  const sealedMedia = !!parts && (parts.images.length > 0 || !!parts.video || !!parts.audio);
  if (!text && !plainMedia && !sealedMedia) return 'nothing to say';
  const route = sendRoute(!!store.get(dmThreadsAtom)[name]?.shield?.on, plainMedia || sealedMedia, store.get(shieldMediaAtom), !plainHere(store.get(shieldStateAtom)));
  if (route === 'refuse') return refused(NO_MEDIA);
  if (route === 'sealed') return plainMedia ? refused(RESEND) : sendSealed(name, text, reply, parts);
  if (sealedMedia) return refused(RESEND);
  try {
    const line = await api.sendDm(name, encodeEmotes(text), images, reply, video, audio, route === 'unsealed');
    append(name, lineOf(line));
    return null;
  } catch (err) {
    if (err instanceof ApiError && err.status === 409 && store.get(shieldDmsAtom)) void fetchThread(name);
    return refused(messageOf(err));
  }
}

function refused(error: string): string {
  showDmNotice(error);
  return error;
}

async function sendSealed(name: string, text: string, reply: number | null, parts: SealedParts | null): Promise<string | null> {
  try {
    return await (await sealer()).sendSealed(name, text, reply, parts);
  } catch (err) {
    return refused(messageOf(err));
  }
}

export async function toggleShield(name: string, on: boolean): Promise<'ok' | 'nudge' | 'failed'> {
  try {
    return await (await sealer()).toggleShield(name, on);
  } catch (err) {
    refused(messageOf(err));
    return 'failed';
  }
}

export async function turnOffChatShield(name: string): Promise<string | null> {
  try {
    return await (await sealer()).shieldOff(name);
  } catch (err) {
    return messageOf(err);
  }
}

export const shieldScreenAtom = atom<string | null>(null);
let screenAfterUnlock: string | null = null;

export function openShieldScreen(name: string) {
  store.set(shieldScreenAtom, name);
}

export function closeShieldScreen() {
  store.set(shieldScreenAtom, null);
}

export function openShieldScreenAfterUnlock(name: string) {
  screenAfterUnlock = name;
}

store.sub(unlockSheetAtom, () => {
  if (!store.get(unlockSheetAtom) && store.get(shieldStateAtom) !== 'ready') screenAfterUnlock = null;
});

store.sub(shieldStateAtom, () => {
  if (store.get(shieldStateAtom) !== 'ready' || !screenAfterUnlock) return;
  openShieldScreen(screenAfterUnlock);
  screenAfterUnlock = null;
});

function shieldAnswer(name: string, err: unknown): boolean {
  if (!(err instanceof ApiError) || err.status !== 409) return false;
  const data = err.data as { pending?: DmShieldPending | null; shield?: DmShield } | null;
  if (data?.pending) patchShield(name, { pending: data.pending });
  else if (data?.shield) patchShield(name, { on: data.shield.on, by: data.shield.by, at: data.shield.at });
  else return false;
  return true;
}

export async function askShield(name: string): Promise<boolean> {
  try {
    const answer = await api.askDmShield(name);
    patchShield(name, { pending: answer.pending });
    return true;
  } catch (err) {
    if (!shieldAnswer(name, err)) refused(messageOf(err));
    return false;
  }
}

export async function dropShieldAsk(name: string, how: 'cancel' | 'decline'): Promise<boolean> {
  try {
    await (how === 'cancel' ? api.cancelDmShield(name) : api.declineDmShield(name));
    patchShield(name, { pending: null });
    return true;
  } catch (err) {
    refused(messageOf(err));
    if (err instanceof ApiError && err.status === 404) patchShield(name, { pending: null });
    return false;
  }
}

export async function acceptShield(name: string): Promise<boolean> {
  const done = await toggleShield(name, true);
  if (done !== 'ok') void fetchThread(name);
  return done === 'ok';
}

function shieldAskOn(frame: ShieldReqFrame) {
  const me = store.get(meAtom);
  if (!me || (frame.from !== me && frame.to !== me)) return;
  const peer = frame.from === me ? frame.to : frame.from;
  if (!store.get(dmThreadsAtom)[peer]?.shield?.optin) return;
  patchShield(peer, { pending: pendingFromFrame(frame) });
  if (frame.state === 'on') void fetchThread(peer);
}

export async function nudgeShield(name: string): Promise<boolean> {
  try {
    const line = await api.nudgeDmShield(name);
    if (line) append(name, lineOf(line));
    return true;
  } catch (err) {
    refused(messageOf(err));
    return false;
  }
}

export async function verifyPeer(name: string, sure: boolean): Promise<void> {
  if (!store.get(dmThreadsAtom)[name]?.keys?.them) return;
  await (await sealer()).verifyPeer(name, sure);
}

export function seenKeysChanged(name: string) {
  patchThread(name, { keysChanged: false });
}

function checkPeerKey(name: string, them: ShieldKey | null): Promise<void> {
  if (!them) return Promise.resolve();
  return sealer()
    .then((s) => s.checkPeerKey(name, them))
    .catch(() => undefined);
}

function openLast(name: string, line: DmLine) {
  void sealer()
    .then((s) => s.openLast(name, line))
    .catch(() => undefined);
}

function openThread(name: string) {
  if (!(store.get(dmThreadsAtom)[name]?.lines ?? []).some((l) => l.sealed && (l.lock === 'pending' || l.lock === 'locked'))) return;
  void sealer()
    .then((s) => s.openThread(name))
    .catch(() => undefined);
}

store.sub(shieldStateAtom, () => {
  if (store.get(shieldStateAtom) !== 'ready') return;
  for (const name of Object.keys(store.get(dmThreadsAtom))) openThread(name);
  for (const d of store.get(dmsAtom)) if (d.last?.sealed && d.last.lock !== 'ok') openLast(d.name, d.last);
});

const dmAttachments = new Map<string, Attachments>();

function sealingFor(name: string): Sealing | null {
  if (!store.get(dmThreadsAtom)[name]?.shield?.on || !store.get(shieldMediaAtom) || plainHere(store.get(shieldStateAtom))) return null;
  return {
    picture: (file, onProgress) => mediaMod().then((m) => m.sealPicture(file, `dm:${name}`, onProgress)),
    video: (file, onProgress) => mediaMod().then((m) => m.sealVideo(file, `dm:${name}`, onProgress)),
    voice: (blob, durationMs, peaks, onProgress) => mediaMod().then((m) => m.sealVoice(blob, durationMs, peaks, `dm:${name}`, onProgress))
  };
}

export function dmAttach(name: string): Attachments {
  let attach = dmAttachments.get(name);
  if (!attach) {
    attach = new Attachments(showDmNotice, () => sealingFor(name));
    dmAttachments.set(name, attach);
  }
  return attach;
}

export function markRead(name: string) {
  const dm = find(name);
  const last = store.get(dmThreadsAtom)[name]?.lines.at(-1);
  if (!dm || !last || (dm.unread === 0 && !viewing(name))) return;
  setUnread(name, 0);
  api.readDm(name, last.id).catch(() => undefined);
}

export async function searchDm(name: string, raw: string): Promise<void> {
  const q = raw.trim();
  if (!q) return;
  const ask = ++asks;
  const me = store.get(meAtom);
  const stale = () => ask !== asks || store.get(meAtom) !== me;
  try {
    const [server, local] = await Promise.all([api.searchDm(name, q).then((r) => r.lines.map(lineOf)), searchHere(name, q)]);
    if (stale()) return;
    const byId = new Map<number, DmLine>();
    for (const line of [...server, ...local]) byId.set(line.id, line);
    const lines = [...byId.values()].sort((a, b) => b.id - a.id);
    store.set(dmResultsAtom, { name, query: q, lines });
  } catch (err) {
    if (stale()) return;
    store.set(dmResultsAtom, null);
    showDmNotice(messageOf(err));
  }
}

async function searchHere(name: string, q: string): Promise<DmLine[]> {
  if (store.get(shieldStateAtom) !== 'ready' || !store.get(shieldDmsAtom)) return [];
  return sealer()
    .then((s) => s.searchHere(name, q))
    .catch(() => []);
}

export function clearDmResults() {
  asks++;
  store.set(dmResultsAtom, null);
}

export async function openDmLine(name: string, id: number): Promise<boolean> {
  const lines = () => store.get(dmThreadsAtom)[name]?.lines ?? [];
  const loaded = () => lines().some((l) => l.id === id);
  while (!loaded()) {
    const thread = store.get(dmThreadsAtom)[name];
    const oldest = thread?.lines[0];
    if (!thread?.loaded || thread.start || !oldest || oldest.id < id) break;
    if (loading.has(name)) {
      await new Promise((done) => setTimeout(done, 100));
      continue;
    }
    if (!(await loadOlderDm(name))) break;
  }
  if (!loaded()) return false;
  store.set(dmJumpAtom, { name, id, n: ++jumps });
  return true;
}

export async function reactDm(name: string, line: DmLine, emoji: string): Promise<void> {
  const me = store.get(meAtom);
  const on = !(line.reactions ?? []).some((r) => r.emoji === emoji && reacted(r, me));
  try {
    const answer = await api.reactDm(name, line.id, emoji, on);
    const reactions = reactionsOf(answer.reactions);
    touchLine(name, line.id, () => reactions);
  } catch (err) {
    showDmNotice(messageOf(err));
  }
}

export function patchLine(name: string, id: number, next: (line: DmLine) => DmLine) {
  const thread = store.get(dmThreadsAtom)[name];
  if (thread?.lines.some((l) => l.id === id)) setThread(name, () => ({ ...thread, lines: thread.lines.map((l) => (l.id === id ? next(l) : l)) }));
  const results = store.get(dmResultsAtom);
  if (results?.name === name && results.lines.some((l) => l.id === id)) store.set(dmResultsAtom, { ...results, lines: results.lines.map((l) => (l.id === id ? next(l) : l)) });
}

function touchLine(name: string, id: number, next: (now: Reaction[] | undefined) => Reaction[]) {
  patchLine(name, id, (l) => ({ ...l, reactions: next(l.reactions) }));
}

function setDmEmbed(peer: string, id: number, embed: LinkEmbed | null) {
  patchLine(peer, id, (l) => ({ ...l, embed, ...(l.sealed ? { embedHidden: embed === null } : {}) }));
}

function embeddedOn(frame: { id: number; from: string; to: string; embed?: unknown }) {
  const me = store.get(meAtom);
  if (!me || (frame.from !== me && frame.to !== me)) return;
  setDmEmbed(frame.from === me ? frame.to : frame.from, frame.id, linkEmbedOf(frame.embed));
}

export function hideDmEmbed(peer: string, line: DmLine) {
  const was = line.embed ?? null;
  setDmEmbed(peer, line.id, null);
  api.hideDmEmbed(peer, line.id).catch((err: unknown) => {
    setDmEmbed(peer, line.id, was);
    showDmNotice(messageOf(err));
  });
}

function goneFrom(lines: DmLine[], id: number): DmLine[] {
  return lines.filter((l) => l.id !== id).map((l) => (l.reply?.id === id && !l.reply.gone ? { ...l, reply: { id, gone: true } } : l));
}

function unreadHolds(name: string, id: number): boolean {
  const dm = find(name);
  if (!dm || dm.unread === 0) return false;
  const theirs = (store.get(dmThreadsAtom)[name]?.lines ?? []).filter((l) => l.from === name);
  if (theirs.some((l) => l.id === id)) return theirs.slice(-dm.unread).some((l) => l.id === id);
  return dm.last?.id === id && dm.last.from === name;
}

function dropDmLine(name: string, id: number) {
  const thread = store.get(dmThreadsAtom)[name];
  if (store.get(shieldDmsAtom))
    void sealer()
      .then((s) => s.forgetLine(name, id))
      .catch(() => undefined);
  const lines = thread ? goneFrom(thread.lines, id) : [];
  if (thread) setThread(name, () => ({ ...thread, lines }));
  const results = store.get(dmResultsAtom);
  if (results?.name === name) store.set(dmResultsAtom, { ...results, lines: goneFrom(results.lines, id) });
  const dm = find(name);
  if (dm?.last?.id === id) {
    const last = lines.at(-1);
    store.set(
      dmsAtom,
      store.get(dmsAtom).map((d) => (d.name === name ? { ...d, last } : d))
    );
    if (!last) void loadDms();
  }
}

export async function deleteDm(name: string, line: DmLine): Promise<void> {
  const thread = store.get(dmThreadsAtom)[name];
  const results = store.get(dmResultsAtom);
  const last = find(name)?.last;
  dropDmLine(name, line.id);
  try {
    await api.deleteDm(name, line.id);
  } catch (err) {
    if (thread && store.get(dmThreadsAtom)[name]) {
      const now = store.get(dmThreadsAtom)[name]!;
      const was = new Map(thread.lines.map((l) => [l.id, l]));
      const back = [...now.lines.filter((l) => l.id !== line.id).map((l) => was.get(l.id) ?? l), line].sort((x, y) => x.id - y.id);
      setThread(name, () => ({ ...now, lines: back }));
    }
    if (results && store.get(dmResultsAtom)?.name === name) store.set(dmResultsAtom, results);
    if (last?.id === line.id)
      store.set(
        dmsAtom,
        store.get(dmsAtom).map((d) => (d.name === name ? { ...d, last } : d))
      );
    showDmNotice(`could not delete it: ${messageOf(err)}`);
  }
}

function dropDmLines(name: string, ids: ReadonlySet<number>) {
  if (ids.size === 0) return;
  const thread = store.get(dmThreadsAtom)[name];
  const lines = thread ? withoutLines(thread.lines, ids) : [];
  if (thread) setThread(name, () => ({ ...thread, lines }));
  const results = store.get(dmResultsAtom);
  if (results?.name === name) store.set(dmResultsAtom, { ...results, lines: withoutLines(results.lines, ids) });
  const dm = find(name);
  if (dm?.last && ids.has(dm.last.id)) {
    const last = lines.at(-1);
    store.set(
      dmsAtom,
      store.get(dmsAtom).map((d) => (d.name === name ? { ...d, last } : d))
    );
    if (!last) void loadDms();
  }
}

export async function deleteMyPlaintext(name: string): Promise<boolean> {
  try {
    await api.deleteDmPlaintext(name);
  } catch (err) {
    showDmNotice(`could not delete them: ${messageOf(err)}`);
    return false;
  }
  const me = store.get(meAtom);
  const thread = store.get(dmThreadsAtom)[name];
  if (me && thread) dropDmLines(name, new Set(thread.lines.filter((l) => isMyPlaintext(l, me)).map((l) => l.id)));
  return true;
}

function unsaidManyOn(frame: { ids: number[]; from: string; to: string }) {
  const me = store.get(meAtom);
  if (!me || (frame.from !== me && frame.to !== me)) return;
  const peer = frame.from === me ? frame.to : frame.from;
  if (frame.from === peer) {
    const held = frame.ids.filter((id) => unreadHolds(peer, id)).length;
    const dm = find(peer);
    if (dm && held > 0) setUnread(peer, Math.max(0, dm.unread - held));
  }
  dropDmLines(peer, new Set(frame.ids));
}

function unsaidOn(frame: { id: number; from: string; to: string }) {
  const me = store.get(meAtom);
  if (!me || (frame.from !== me && frame.to !== me)) return;
  const peer = frame.from === me ? frame.to : frame.from;
  if (frame.from === peer && unreadHolds(peer, frame.id)) {
    const dm = find(peer);
    if (dm) setUnread(peer, dm.unread - 1);
  }
  dropDmLine(peer, frame.id);
}

export function showDmNotice(text: string, retry?: () => void) {
  const words = clampWords(wordsOf(text));
  if (!words) return;
  store.set(dmNoticeAtom, { words, at: Date.now(), ...(retry ? { retry } : {}) });
  if (noticeTimer) clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => store.set(dmNoticeAtom, null), NOTICE_MS);
}

export function retryDmNotice(retry: () => void, since: number) {
  const notice = store.get(dmNoticeAtom);
  if (notice && notice.at >= since) store.set(dmNoticeAtom, { ...notice, retry });
}

export function clearDmNotice() {
  if (noticeTimer) clearTimeout(noticeTimer);
  noticeTimer = null;
  if (store.get(dmNoticeAtom)) store.set(dmNoticeAtom, null);
}

const promptTimers = new Map<string, ReturnType<typeof setTimeout>>();

export function setDmPrompt(name: string, kind: DmPrompt) {
  store.set(dmPromptAtom, { ...store.get(dmPromptAtom), [name]: kind });
  const was = promptTimers.get(name);
  if (was) clearTimeout(was);
  promptTimers.set(
    name,
    setTimeout(() => clearDmPrompt(name), PROMPT_MS)
  );
}

export function clearDmPrompt(name?: string) {
  const prompts = store.get(dmPromptAtom);
  const names = name === undefined ? Object.keys(prompts) : [name];
  for (const n of names) {
    const was = promptTimers.get(n);
    if (was) clearTimeout(was);
    promptTimers.delete(n);
  }
  if (!names.some((n) => n in prompts)) return;
  const next = { ...prompts };
  for (const n of names) delete next[n];
  store.set(dmPromptAtom, next);
}

store.sub(dmActiveAtom, () => {
  clearDmPrompt();
  clearDmNotice();
});

function retarget(fromId: string, peer: string) {
  const dms = store.get(dmsAtom);
  const prior = dms.find((d) => d.id === fromId && d.name !== peer);
  if (!prior) return;
  const old = prior.name;
  const threads = store.get(dmThreadsAtom);
  const moved = threads[old];
  if (moved) {
    const next = { ...threads };
    delete next[old];
    const there = next[peer];
    next[peer] = there ? { ...moved, ...there, lines: merge(there.lines, moved.lines), loaded: there.loaded || moved.loaded, start: there.start && moved.start } : moved;
    store.set(dmThreadsAtom, next);
  }
  store.set(
    dmsAtom,
    dms.flatMap((d) => {
      if (d === prior) return [{ ...prior, name: peer }];
      if (d.name === peer || d.name === old) return [];
      return [d];
    })
  );
  if (store.get(dmActiveAtom) === old) store.set(dmActiveAtom, peer);
  const results = store.get(dmResultsAtom);
  if (results?.name === old) store.set(dmResultsAtom, { ...results, name: peer });
}

function arrived(frame: {
  id: number;
  from: string;
  to: string;
  text: string;
  at: number;
  from_id?: string;
  images?: string[];
  video?: ChatVideo;
  audio?: ChatAudio;
  mentions?: string[];
  call?: unknown;
  kind?: unknown;
  mascot?: unknown;
  sealed?: unknown;
  notice?: unknown;
}) {
  const me = store.get(meAtom);
  if (!me || (frame.from !== me && frame.to !== me)) return;
  const peer = frame.from === me ? frame.to : frame.from;
  if (frame.from_id) retarget(frame.from_id, peer);
  if (!find(peer)) {
    upsert(personFor(peer));
    void loadDms();
  }
  const line = lineOf(frame);
  append(peer, line);
  if (line.notice === 'shield_on' || line.notice === 'shield_off') patchShield(peer, { on: line.notice === 'shield_on', by: line.from, at: line.at });
  if (line.sealed) openThread(peer);
  if (frame.from === me) return;
  if (viewing(peer)) markRead(peer);
  else {
    const dm = find(peer);
    if (dm) setUnread(peer, dm.unread + 1);
  }
}

function readElsewhere(frame: { name: string; peer: string; id: number }) {
  if (frame.name !== store.get(meAtom)) return;
  const lines = store.get(dmThreadsAtom)[frame.peer]?.lines ?? [];
  setUnread(frame.peer, lines.filter((l) => l.from === frame.peer && l.id > frame.id).length);
}

function reactedOn(frame: { id: number; from: string; to: string; emoji: string; on: boolean }) {
  const me = store.get(meAtom);
  if (!me || (frame.from !== me && frame.to !== me)) return;
  const peer = frame.from === me ? frame.to : frame.from;
  touchLine(peer, frame.id, (now) => applyReaction(now, frame.emoji, frame.from, frame.on, me));
}

function keysMoved(frame: { name: string; user_id: string; kid: string | null }) {
  const me = store.get(meAtom);
  if (!me) return;
  if (frame.name === me) {
    void loadShield();
    return;
  }
  const thread = store.get(dmThreadsAtom)[frame.name];
  if (!thread) return;
  const mine = thread.keys?.me ?? null;
  if (!frame.kid) {
    patchThread(frame.name, { keys: { me: mine, them: null } });
    return;
  }
  if (thread.keys?.them?.kid === frame.kid) return;
  api
    .shieldKeysOf(frame.name)
    .then((them) => {
      patchThread(frame.name, { keys: { me: mine, them } });
      return checkPeerKey(frame.name, them);
    })
    .catch(() => patchThread(frame.name, { keys: { me: mine, them: null } }));
}

let linkWasOpen = false;
onEvents((event) => {
  if (event.type === 'dm') arrived(event);
  else if (event.type === 'shield_keys') keysMoved(event);
  else if (event.type === 'dm_shield_req') shieldAskOn(event);
  else if (event.type === 'dm_react') reactedOn(event);
  else if (event.type === 'dm_embed') embeddedOn(event);
  else if (event.type === 'dm_delete') unsaidOn(event);
  else if (event.type === 'dm_delete_many') unsaidManyOn(event);
  else if (event.type === 'dm_read') readElsewhere(event);
  else if (event.type === 'link') {
    if (event.phase !== 'open') return;
    if (linkWasOpen && store.get(meAtom)) {
      void loadDms();
      const threads = store.get(dmThreadsAtom);
      store.set(dmThreadsAtom, Object.fromEntries(Object.entries(threads).map(([name, t]) => [name, { ...t, loaded: false }])));
      const active = store.get(dmActiveAtom);
      if (active) void loadThread(active);
    }
    linkWasOpen = true;
  }
});
