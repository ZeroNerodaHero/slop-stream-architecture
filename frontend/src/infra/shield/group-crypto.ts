import { api, ApiError, messageOf } from '@/infra/api';
import { type ChatLine, type ChatReply, serverChat } from '@/infra/atoms/chat-atoms';
import { roomAtom } from '@/infra/atoms/room-atoms';
import { shieldPreviewsAtom } from '@/infra/atoms/settings-atoms';
import { shieldCacheKey, shieldSigner } from '@/infra/atoms/shield-atoms';
import { groupKeysAtom, isSealedLine, lineOf, openShown, setGroupKeys } from '@/infra/atoms/shield-group-atoms';
import { shieldConfigAtom, shieldStateAtom } from '@/infra/atoms/shield-state';
import type { Attached } from '@/infra/chat-attach';
import { codeFree } from '@/infra/code-text';
import { encodeEmotes, plainEmotes } from '@/infra/emotes';
import { firstLink } from '@/infra/link-embed';
import { type Bytes, b64u, random, utf8 } from '@/infra/shield/codec';
import { get, put, within } from '@/infra/shield/db';
import { fitBlobs, mentionsOf, NO_MEDIA, seenAdd, seenCheck } from '@/infra/shield/dm-logic';
import { cacheGet, cachePut, keepSeen, seenBook } from '@/infra/shield/dm-store';
import { openGroup, sealGroup } from '@/infra/shield/envelope';
import { groupApi, type GroupShieldLoad } from '@/infra/shield/group-api';
import { checkGroup, epochOf, epochWire, wrapOf, wrapWire } from '@/infra/shield/group-check';
import { createEpoch, type Epoch, openWrap, type Reason, REASONS, wrapTo } from '@/infra/shield/group-keys';
import { type EmbedCard, type Inner, type MediaRef, textInner } from '@/infra/shield/inner';
import { fromWire, type PublicKey } from '@/infra/shield/keys';
import { gcmOpen, gcmSeal, type Signer } from '@/infra/shield/primitives';
import { blobsOf, mediaOf } from '@/infra/shield/shown';
import { store } from '@/infra/store';
import { embedOf } from '@/shared-components/ChatEmbeds';

type Open = {
  group: string;
  sid: string;
  epochs: Epoch[];
  keys: Map<number, Bytes>;
  newest: number;
  names: Map<string, string>;
  book: Map<string, PublicKey>;
  keeper: boolean;
};

const SEALED_CHARS = 500;
const QUOTE_CHARS = 120;
const ROTATE_JITTER_MS = 3000;
const WRAP_JITTER_MS = 5000;
const RETRY_MS = 5000;
const TRIES = 3;

let open: Open | null = null;
let gen = 0;
let rotateTimer: ReturnType<typeof setTimeout> | null = null;
let wrapTimer: ReturnType<typeof setTimeout> | null = null;
let rotating = false;
const history = new Map<string, Promise<PublicKey | null>>();

const jitter = (ms: number) => Math.floor(Math.random() * ms);
const placeOf = (sid: string) => `group:${sid}`;
const rowOf = (id: string) => Number(id.slice(1));
const wipeKeys = (keys: Map<number, Bytes>) => {
  for (const K of keys.values()) K.fill(0);
  keys.clear();
};

function selfKey(signer: Signer): PublicKey {
  return { userId: signer.userId, kid: signer.kid, x25519: signer.xpk, ed25519: signer.edpk, bindingSig: new Uint8Array(64), createdMs: 0 };
}

function keyFor(book: Map<string, PublicKey>, kid: string): Promise<PublicKey | null> {
  const signer = shieldSigner();
  if (signer && b64u.encode(signer.kid) === kid) return Promise.resolve(selfKey(signer));
  const known = book.get(kid);
  if (known) return Promise.resolve(known);
  let got = history.get(kid);
  if (!got) {
    got = api
      .shieldKeyHistory(kid)
      .then((w) => fromWire(w))
      .catch(() => {
        history.delete(kid);
        return null;
      });
    history.set(kid, got);
  }
  return got;
}

const groupKeyId = (sid: string, n: number) => `${sid}:${String(n).padStart(10, '0')}`;
const groupKeyAad = (k: string) => utf8(`nodentity/shield/v1/groupkey:${k}`);

async function keepKey(cache: CryptoKey, sid: string, n: number, K: Uint8Array) {
  const k = groupKeyId(sid, n);
  if (await get('groupKeys', k).catch(() => null)) return;
  const iv = random(12);
  const ct = await gcmSeal(cache, iv, K, groupKeyAad(k));
  await put('groupKeys', k, { k, iv, ct });
}

async function cachedKeys(cache: CryptoKey, sid: string): Promise<Map<number, Bytes>> {
  const out = new Map<number, Bytes>();
  const rows = await within<{ k: string; iv: Uint8Array; ct: Uint8Array }>('groupKeys', `${sid}:`, `${sid}:￿`).catch(() => []);
  for (const row of rows) {
    try {
      const K = await gcmOpen(cache, row.iv, row.ct, groupKeyAad(row.k));
      out.set(Number(row.k.slice(sid.length + 1)), K);
    } catch {
      continue;
    }
  }
  return out;
}

const keyedOf = (info: GroupShieldLoad, book: Map<string, PublicKey>) =>
  info.members.flatMap((m) => {
    const key = m.kid ? book.get(m.kid) : undefined;
    return key && key.userId === m.id ? [key] : [];
  });

async function bookOf(group: string): Promise<Map<string, PublicKey>> {
  const book = new Map<string, PublicKey>();
  for (const w of await groupApi.keys(group)) {
    const key = fromWire(w);
    if (key && key.userId === w.user_id) book.set(w.kid, key);
  }
  return book;
}

export function close() {
  gen++;
  if (open) wipeKeys(open.keys);
  open = null;
  if (rotateTimer) clearTimeout(rotateTimer);
  if (wrapTimer) clearTimeout(wrapTimer);
  rotateTimer = null;
  wrapTimer = null;
}

export async function load(group: string, fresh = false): Promise<void> {
  const mine = ++gen;
  const signer = shieldSigner();
  const cache = shieldCacheKey();
  if (!signer || !cache || store.get(shieldStateAtom) !== 'ready') {
    setGroupKeys(group, 'locked');
    lockShown(group);
    return;
  }
  if (store.get(groupKeysAtom)?.state !== 'ready') setGroupKeys(group, 'loading');
  let info: GroupShieldLoad;
  let book: Map<string, PublicKey>;
  try {
    [info, book] = await Promise.all([groupApi.shield(group), bookOf(group)]);
  } catch {
    if (mine === gen) setTimeout(() => mine === gen && void load(group, fresh), RETRY_MS);
    return;
  }
  if (mine !== gen) return;
  const sid = info.shield_id;
  const bad = (epochs: Epoch[] = []) => {
    if (open) wipeKeys(open.keys);
    open = { group, sid, epochs, keys: new Map(), newest: info.epoch, names: namesOf(info), book, keeper: info.keeper };
    setGroupKeys(group, 'bad');
    openShown(group);
  };
  const epochs = info.epochs.map((w) => epochOf(sid, w));
  if (epochs.some((e) => e === null)) return bad();
  const valid = epochs as Epoch[];
  const creators = new Map<number, PublicKey | null>();
  for (const e of valid) creators.set(e.epoch, await keyFor(book, b64u.encode(e.creatorKid)));
  const opened = new Map<number, Uint8Array>();
  for (const wire of info.my_wraps) {
    const wrap = wrapOf(sid, wire);
    const wrapper = wrap ? await keyFor(book, wire.wrapper_kid) : null;
    const K = wrap && wrapper ? await openWrap(signer, wrap, wrapper) : null;
    if (!K) return bad(valid);
    opened.set(wrap!.epoch, K);
  }
  for (const [n, K] of await cachedKeys(cache, sid)) if (!opened.has(n)) opened.set(n, K);
  const settled = info.rotate_since == null;
  const keyed = keyedOf(info, book).map((k) => k.userId);
  const checked = await checkGroup({
    shieldId: sid,
    epochs: valid,
    opened,
    creatorKey: (e) => creators.get(e.epoch) ?? null,
    members: settled && fresh ? keyed : null,
    roster: settled ? info.members.map((m) => m.id) : undefined
  });
  for (const K of opened.values()) K.fill(0);
  if (mine !== gen) return;
  if (checked.state === 'bad') return bad(valid);
  if (open) wipeKeys(open.keys);
  const keys = checked.state === 'ok' ? checked.keys : new Map<number, Bytes>();
  open = { group, sid, epochs: valid, keys, newest: checked.newest, names: namesOf(info), book, keeper: info.keeper };
  for (const [n, K] of keys) void keepKey(cache, sid, n, Uint8Array.from(K)).catch(() => undefined);
  setGroupKeys(group, keys.has(checked.newest) ? 'ready' : 'awaiting');
  openShown(group);
  if (!settled) rotateSoon(group, 'remove');
  if (info.keeper && info.pending.length > 0) wrapPendingSoon(group);
}

function namesOf(info: GroupShieldLoad): Map<string, string> {
  return new Map(info.members.map((m) => [m.id, m.name]));
}

function lockShown(group: string) {
  const chat = serverChat(group);
  for (const line of store.get(chat.linesAtom)) if (line.sealed && line.lock !== 'ok') chat.patchLine(line.channel ?? null, line.id, (l) => ({ ...l, lock: 'locked' }));
}

function cidOf(channel: string | undefined): string | null {
  return (store.get(roomAtom)?.channels ?? []).find((c) => c.name === channel)?.uid ?? null;
}

async function quoteOf(group: string, id: string): Promise<ChatReply | undefined> {
  const there = store.get(serverChat(group).linesAtom).find((l) => l.id === id);
  if (there && there.lock === 'ok') {
    return { id, from: there.from, text: [...there.text].slice(0, QUOTE_CHARS).join(''), avatar: there.avatar, images: there.images.length, video: !!there.video, audio: !!there.audio };
  }
  const o = open;
  const cache = shieldCacheKey();
  const hit = o && cache ? await cacheGet(cache, placeOf(o.sid), rowOf(id)).catch(() => null) : null;
  if (!hit || !o) return undefined;
  return { id, from: o.names.get(hit.from) ?? '', text: [...hit.inner.text].slice(0, QUOTE_CHARS).join(''), images: hit.inner.images.length };
}

async function shownOf(group: string, sid: string, line: ChatLine, inner: Inner, from: string): Promise<Partial<ChatLine>> {
  const reply = typeof inner.reply?.id === 'string' ? await quoteOf(group, inner.reply.id) : undefined;
  const media = mediaOf(inner, placeOf(sid), from);
  if (line.embedHidden) delete media.embed;
  return { text: inner.text, mentions: inner.mentions.length > 0 ? inner.mentions : undefined, reply, ...media, lock: 'ok' };
}

async function openOne(group: string, o: Open, line: ChatLine): Promise<Partial<ChatLine>> {
  const cache = shieldCacheKey();
  const from = line.fromId;
  const cid = cidOf(line.channel);
  if (!cache || !from || !cid) return { lock: 'bad' };
  const row = rowOf(line.id);
  const mid = (line.sealed as { mid?: unknown }).mid;
  const hit = await cacheGet(cache, placeOf(o.sid), row).catch(() => null);
  if (hit && hit.mid === mid && hit.from === from) return shownOf(group, o.sid, line, hit.inner, from);
  const opened = await openGroup(line.sealed, {
    sid: o.sid,
    cid,
    rowFrom: from,
    senderKey: (kid) => keyFor(o.book, kid),
    epochKey: (n) => Promise.resolve(o.keys.get(n) ?? null)
  });
  if (opened.state !== 'ok') return { lock: opened.state };
  if (opened.inner.kind !== 'text') return { lock: 'bad' };
  const seenKey = `g:${opened.from}`;
  const book = await seenBook(seenKey);
  const seen = seenCheck(book, opened.mid, row);
  if (seen === 'swapped' || seen === 'replay') return { lock: 'bad' };
  if (seen === 'new') {
    seenAdd(book, opened.mid, row);
    void keepSeen(seenKey, book);
  }
  await cachePut(cache, placeOf(o.sid), { id: row, from, at: line.at, mid: opened.mid, inner: opened.inner }).catch(() => undefined);
  return shownOf(group, o.sid, line, opened.inner, from);
}

const opening = new Set<string>();

export async function openLines(group: string, lines: ChatLine[]): Promise<void> {
  const chat = serverChat(group);
  for (const line of [...lines].reverse()) {
    if (!line.sealed) continue;
    const o = open;
    if (!o || o.group !== group) {
      if (store.get(shieldStateAtom) !== 'ready') chat.patchLine(line.channel ?? null, line.id, (l) => ({ ...l, lock: 'locked' }));
      continue;
    }
    if (store.get(groupKeysAtom)?.state === 'bad') {
      chat.patchLine(line.channel ?? null, line.id, (l) => ({ ...l, lock: 'bad' }));
      continue;
    }
    const key = `${group}:${line.id}`;
    if (opening.has(key)) continue;
    opening.add(key);
    try {
      const shown = await openOne(group, o, line).catch((): Partial<ChatLine> => ({ lock: 'bad' }));
      if (open !== o) continue;
      chat.patchLine(line.channel ?? null, line.id, (l) => ({ ...l, ...shown }));
    } finally {
      opening.delete(key);
    }
  }
}

async function cardFor(group: string, words: string): Promise<EmbedCard | null> {
  if (!store.get(shieldConfigAtom)?.enabled.unfurl || !store.get(shieldPreviewsAtom)) return null;
  const link = firstLink(codeFree(words));
  if (!link || embedOf(link) !== null || !link.startsWith('https:')) return null;
  return import('@/infra/shield/media').then((m) => m.unfurlCard(link, `group:${group}`)).catch(() => null);
}

export async function send(group: string, channel: string, text: string, reply: ChatLine | null, taken: Attached): Promise<string | null> {
  const signer = shieldSigner();
  if (!signer) return 'unlock private messages first';
  const cid = cidOf(channel);
  if (!cid) return 'update the app to chat here';
  if (taken.pictures.some((p) => !p.sealed) || (taken.video && !taken.video.sealed) || (taken.voice && !taken.voice.sealed)) return NO_MEDIA;
  const words = encodeEmotes(text);
  if ([...plainEmotes(words)].length > SEALED_CHARS) return 'too long';
  const images = taken.pictures.map((p) => p.sealed as MediaRef);
  const video = (taken.video?.sealed ?? null) as Inner['video'];
  const audio = (taken.voice?.sealed ?? null) as Inner['audio'];
  if (!words && images.length === 0 && !video && !audio) return 'nothing to say';
  let embed = await cardFor(group, words);
  const fit = fitBlobs({ images: images.length, video: !!video, poster: !!video?.poster, audio: !!audio, preview: !!embed?.image });
  if (!fit) return 'too many files';
  if (embed?.image && !fit.preview) {
    embed = { ...embed };
    delete embed.image;
  }
  const mentions = mentionsOf(words);
  const inner = textInner(words, { mentions, reply: reply?.sealed ? { id: reply.id } : null, images, video, audio, embed });
  for (let tries = 0; tries < 2; tries++) {
    const o = open;
    if (!o || o.group !== group) return 'loading keys…';
    if (store.get(groupKeysAtom)?.state === 'bad') return 'group keys look wrong';
    if (store.get(roomAtom)?.shield?.rotate_since != null) return 'updating keys…';
    const K = o.keys.get(o.newest);
    if (!K) return 'awaiting keys';
    let wire;
    try {
      wire = (await sealGroup(signer, { sid: o.sid, cid, epoch: o.newest, K }, inner)).wire;
    } catch (err) {
      return messageOf(err);
    }
    try {
      const answer = await groupApi.send(group, channel, { sealed: wire, blobs: blobsOf(inner), mentions: mentions.slice(0, 20) });
      if (!isSealedLine(answer)) return null;
      const line = lineOf(answer);
      const cache = shieldCacheKey();
      if (cache) await cachePut(cache, placeOf(o.sid), { id: rowOf(line.id), from: signer.userId, at: line.at, mid: wire.mid, inner }).catch(() => undefined);
      serverChat(group).addSealed(channel, { ...line, ...(await shownOf(group, o.sid, line, inner, signer.userId)) });
      return null;
    } catch (err) {
      if (!(err instanceof ApiError) || err.status !== 409) return messageOf(err);
      if (err.message === 'updating keys') return 'updating keys…';
      await load(group);
    }
  }
  return 'keys changed. send again';
}

export function rotateSoon(group: string, reason: string) {
  if (rotateTimer || rotating) return;
  rotateTimer = setTimeout(() => {
    rotateTimer = null;
    void rotate(group, (REASONS as readonly string[]).includes(reason) && reason !== 'create' ? (reason as Reason) : 'remove');
  }, jitter(ROTATE_JITTER_MS));
}

async function rotate(group: string, reason: Reason): Promise<void> {
  const signer = shieldSigner();
  if (!signer || rotating) return;
  rotating = true;
  let wait: number | null = null;
  try {
    for (let tries = 0; tries < TRIES; tries++) {
      const o = open;
      if (!o || o.group !== group || store.get(roomAtom)?.shield?.rotate_since == null) return;
      const claim = await groupApi.claim(group);
      if (!claim.granted) {
        wait = claim.lease_ms + jitter(ROTATE_JITTER_MS);
        return;
      }
      const [info, book] = await Promise.all([groupApi.shield(group), bookOf(group)]);
      if (info.rotate_since == null) return;
      const prev = o.keys.get(info.epoch);
      if (!prev || open !== o) {
        await load(group);
        continue;
      }
      const keyed = keyedOf(info, book);
      if (!keyed.some((k) => k.userId === signer.userId)) return;
      const n = info.epoch + 1;
      const { K, epoch } = await createEpoch(signer, info.shield_id, n, reason, keyed.map((k) => k.userId), prev);
      const wraps = [];
      for (const key of keyed) wraps.push(wrapWire(await wrapTo(signer, key, info.shield_id, n, K)));
      try {
        await groupApi.epoch(group, { epoch: epochWire(epoch), wraps });
        K.fill(0);
        await load(group);
        return;
      } catch (err) {
        K.fill(0);
        if (!(err instanceof ApiError) || err.status !== 409) throw err;
        await load(group);
      }
    }
  } catch {
    wait = RETRY_MS;
  } finally {
    rotating = false;
    if (wait !== null && open?.group === group) {
      rotateTimer = setTimeout(() => {
        rotateTimer = null;
        void rotate(group, reason);
      }, wait);
    }
  }
}

export function wrapPendingSoon(group: string) {
  if (wrapTimer || !open?.keeper) return;
  wrapTimer = setTimeout(() => {
    wrapTimer = null;
    void wrapPending(group).catch(() => undefined);
  }, jitter(WRAP_JITTER_MS));
}

async function wrapPending(group: string): Promise<void> {
  const signer = shieldSigner();
  const o = open;
  if (!signer || !o || o.group !== group || !o.keeper) return;
  const [info, book] = await Promise.all([groupApi.shield(group), bookOf(group)]);
  const K = o.keys.get(info.epoch);
  if (!K || info.pending.length === 0) return;
  const wraps = [];
  for (const p of info.pending) {
    if (!p.kid) continue;
    const key = book.get(p.kid) ?? (await keyFor(book, p.kid));
    if (!key || key.userId !== p.id) continue;
    wraps.push(wrapWire(await wrapTo(signer, key, info.shield_id, info.epoch, K)));
  }
  if (wraps.length === 0) return;
  await groupApi.wraps(group, wraps).catch((err: unknown) => {
    if (!(err instanceof ApiError) || err.status !== 409) throw err;
  });
}

async function keyOfName(name: string): Promise<PublicKey | null> {
  const wire = await api.shieldKeysOf(name).catch(() => null);
  const key = wire ? fromWire(wire) : null;
  return key && wire && key.userId === wire.user_id ? key : null;
}

export async function flip(group: string, keepers: string[]): Promise<string | null> {
  const signer = shieldSigner();
  const cache = shieldCacheKey();
  if (!signer || !cache) return 'unlock private messages first';
  const shieldId = crypto.randomUUID();
  const keyed = new Map<string, PublicKey>();
  for (const key of (await bookOf(group).catch(() => new Map<string, PublicKey>())).values()) keyed.set(key.userId, key);
  keyed.set(signer.userId, selfKey(signer));
  for (let tries = 0; tries < TRIES; tries++) {
    const { K, epoch } = await createEpoch(signer, shieldId, 1, 'create', [...keyed.keys()], null);
    const wraps = [];
    for (const key of keyed.values()) wraps.push(wrapWire(await wrapTo(signer, key, shieldId, 1, K)));
    try {
      await groupApi.flip(group, { shield_id: shieldId, epoch: epochWire(epoch), wraps, keepers: keepers.slice(0, 10) });
      await keepKey(cache, shieldId, 1, K).catch(() => undefined);
      return null;
    } catch (err) {
      if (!(err instanceof ApiError) || err.status !== 409) return messageOf(err);
      const data = (err.data ?? {}) as { missing?: unknown; extra?: unknown };
      const missing = Array.isArray(data.missing) ? data.missing.filter((n): n is string => typeof n === 'string') : [];
      const extra = Array.isArray(data.extra) ? data.extra.filter((n): n is string => typeof n === 'string') : [];
      if (missing.length === 0 && extra.length === 0) return messageOf(err);
      for (const id of extra) if (id !== signer.userId) keyed.delete(id);
      for (const name of missing) {
        const key = await keyOfName(name);
        if (!key) return `${name}'s keys don't check out`;
        keyed.set(key.userId, key);
      }
    } finally {
      K.fill(0);
    }
  }
  return 'members changed. try again';
}

export async function approve(group: string, name: string, kid: string | null): Promise<string | null> {
  if (!kid) {
    await groupApi.approve(group, name, []);
    return null;
  }
  const signer = shieldSigner();
  const o = open;
  if (!signer || !o || o.group !== group) return 'unlock private messages first';
  const K = o.keys.get(o.newest);
  if (!K) return 'awaiting keys';
  const wire = await api.shieldKeysOf(name);
  const key = fromWire(wire);
  if (!key || wire.kid !== kid || key.userId !== wire.user_id) return "their keys don't check out";
  const wrap = await wrapTo(signer, key, o.sid, o.newest, K);
  await groupApi.approve(group, name, [wrapWire(wrap)]);
  return null;
}
