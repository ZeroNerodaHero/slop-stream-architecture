import { api, ApiError, type DmLine, type DmReply, messageOf, type ShieldKey } from '@/infra/api';
import { meAtom, myIdAtom } from '@/infra/atoms/auth-atoms';
import { append, dmsAtom, dmThreadsAtom, find, lineOf, patchLine, patchThread, type SealedParts, showDmNotice } from '@/infra/atoms/dm-atoms';
import { shieldPreviewsAtom } from '@/infra/atoms/settings-atoms';
import { loadShield, shieldCacheKey, shieldSigner } from '@/infra/atoms/shield-atoms';
import { shieldConfigAtom, shieldStateAtom } from '@/infra/atoms/shield-state';
import { codeFree } from '@/infra/code-text';
import { firstLink, type LinkEmbed } from '@/infra/link-embed';
import { encodeEmotes, plainEmotes } from '@/infra/emotes';
import { b64u } from '@/infra/shield/codec';
import { fitBlobs, KEYS_CHANGED, keysChangedOf, mentionsOf, seenAdd, seenCheck, SKEW_MS } from '@/infra/shield/dm-logic';
import { cacheAll, cacheDel, cacheGet, cachePut, dmPlace, keepSeen, markVerified, pinPeer, seenBook } from '@/infra/shield/dm-store';
import { openDm as openEnvelope, sealDm } from '@/infra/shield/envelope';
import { controlInner, type EmbedCard, type Inner, type MediaRef, type SealedMedia, type SealedPart, textInner } from '@/infra/shield/inner';
import { fromWire, type PublicKey } from '@/infra/shield/keys';
import { parseLocalSearch, searchLocal } from '@/infra/shield/search';
import { store } from '@/infra/store';
import { embedOf } from '@/shared-components/ChatEmbeds';

const SEALED_CHARS = 500;
const QUOTE_CHARS = 120;

function refused(error: string): string {
  showDmNotice(error);
  return error;
}

const asKey = (x: unknown): ShieldKey | null => (x && typeof x === 'object' && typeof (x as ShieldKey).kid === 'string' && typeof (x as ShieldKey).user_id === 'string' ? (x as ShieldKey) : null);

function peerKeyOf(name: string): PublicKey | null {
  const them = store.get(dmThreadsAtom)[name]?.keys?.them;
  const key = them ? fromWire(them) : null;
  return key && key.userId === them?.user_id ? key : null;
}

async function takeKeys(name: string, keys: { me: unknown; them: unknown }) {
  const me = asKey(keys.me);
  const them = asKey(keys.them);
  patchThread(name, { keys: { me: me?.kid ?? null, them } });
  const signer = shieldSigner();
  if (signer && me && me.kid !== b64u.encode(signer.kid)) void loadShield();
  await checkPeerKey(name, them);
}

async function remember(name: string, id: number, at: number, mid: string, inner: Inner | null) {
  const signer = shieldSigner();
  if (!signer) return;
  const book = await seenBook(signer.userId);
  seenAdd(book, mid, id);
  void keepSeen(signer.userId, book);
  const place = placeOf(name);
  const cache = shieldCacheKey();
  if (inner && place && cache) await cachePut(cache, place, { id, from: signer.userId, at, mid, inner }).catch(() => undefined);
}

async function cardFor(name: string, words: string): Promise<EmbedCard | null> {
  if (!store.get(shieldConfigAtom)?.enabled.unfurl || !store.get(shieldPreviewsAtom)) return null;
  const link = firstLink(codeFree(words));
  if (!link || embedOf(link) !== null || !link.startsWith('https:')) return null;
  return import('@/infra/shield/media').then((m) => m.unfurlCard(link, name)).catch(() => null);
}

function blobsOf(inner: Inner): string[] {
  const ids = inner.images.map((r) => r.id);
  if (inner.video) ids.push(inner.video.id, ...(inner.video.poster ? [inner.video.poster.id] : []));
  if (inner.audio) ids.push(inner.audio.id);
  if (inner.embed?.image) ids.push(inner.embed.image.id);
  return ids;
}

export async function sendSealed(name: string, text: string, reply: number | null, parts: SealedParts | null = null): Promise<string | null> {
  const signer = shieldSigner();
  if (!signer) return refused('unlock private messages first');
  const them = peerKeyOf(name);
  if (!them) return refused("they haven't set up private messaging");
  const words = encodeEmotes(text);
  if ([...plainEmotes(words)].length > SEALED_CHARS) return refused('too long');
  const images = (parts?.images ?? []) as MediaRef[];
  const video = (parts?.video ?? null) as Inner['video'];
  const audio = (parts?.audio ?? null) as Inner['audio'];
  let embed = await cardFor(name, words);
  const fit = fitBlobs({ images: images.length, video: !!video, poster: !!video?.poster, audio: !!audio, preview: !!embed?.image });
  if (!fit) return refused('too many files');
  if (embed?.image && !fit.preview) {
    embed = { ...embed };
    delete embed.image;
  }
  const inner = textInner(words, { mentions: mentionsOf(words), reply: reply === null ? null : { id: reply }, images, video, audio, embed });
  let sealed;
  try {
    sealed = (await sealDm(signer, them, inner)).wire;
  } catch (err) {
    return refused(messageOf(err));
  }
  try {
    const answer = await api.sendSealedDm(name, sealed, blobsOf(inner));
    await remember(name, answer.id, answer.at, sealed.mid, inner);
    append(name, { ...lineOf(answer), ...(await shownOf(name, inner, signer.userId)), lock: 'ok' });
    return null;
  } catch (err) {
    const changed = err instanceof ApiError ? keysChangedOf(err.data) : null;
    if (!changed) return refused(messageOf(err));
    await takeKeys(name, changed);
    return refused(KEYS_CHANGED);
  }
}

export async function toggleShield(name: string, on: boolean): Promise<'ok' | 'nudge' | 'failed'> {
  const signer = shieldSigner();
  if (!signer) {
    refused('unlock private messages first');
    return 'failed';
  }
  const them = peerKeyOf(name);
  if (!them) return 'nudge';
  try {
    const { wire } = await sealDm(signer, them, controlInner(on ? 'on' : 'off'));
    const answer = await api.setDmShield(name, on, wire);
    patchThread(name, { shield: { on: answer.on, by: answer.by, at: answer.at } });
    await remember(name, answer.id, answer.at ?? Date.now(), wire.mid, null);
    return 'ok';
  } catch (err) {
    if (err instanceof ApiError && (err.data as { nudge?: unknown } | null)?.nudge === true) {
      const keys = store.get(dmThreadsAtom)[name]?.keys;
      patchThread(name, { keys: { me: keys?.me ?? null, them: null } });
      return 'nudge';
    }
    const changed = err instanceof ApiError ? keysChangedOf(err.data) : null;
    if (changed) await takeKeys(name, changed);
    refused(changed ? 'keys changed. try again' : messageOf(err));
    return 'failed';
  }
}

export async function verifyPeer(name: string, sure: boolean): Promise<void> {
  const them = store.get(dmThreadsAtom)[name]?.keys?.them;
  if (!them) return;
  await markVerified(them.user_id, sure ? them.kid : null).catch(() => undefined);
  patchThread(name, { verified: sure, keysChanged: false });
}

export async function checkPeerKey(name: string, them: ShieldKey | null) {
  if (!them) return;
  const key = fromWire(them);
  if (!key || key.userId !== them.user_id) {
    const keys = store.get(dmThreadsAtom)[name]?.keys;
    patchThread(name, { keys: { me: keys?.me ?? null, them: null } });
    return;
  }
  const pinned = await pinPeer(key).catch(() => null);
  if (!pinned) return;
  patchThread(name, { verified: pinned.verified, ...(pinned.pin === 'changed' ? { keysChanged: true } : {}) });
}

function peerIdOf(name: string): string | null {
  return store.get(dmThreadsAtom)[name]?.keys?.them?.user_id || find(name)?.id || null;
}

function placeOf(name: string): string | null {
  const myId = store.get(myIdAtom);
  const peerId = peerIdOf(name);
  return myId && peerId ? dmPlace(myId, peerId) : null;
}

const keyCache = new Map<string, Promise<PublicKey | null>>();

export const forgetKeys = () => keyCache.clear();

function senderKeyFor(name: string) {
  return (kid: string): Promise<PublicKey | null> => {
    const signer = shieldSigner();
    if (signer && b64u.encode(signer.kid) === kid)
      return Promise.resolve({ userId: signer.userId, kid: signer.kid, x25519: signer.xpk, ed25519: signer.edpk, bindingSig: new Uint8Array(64), createdMs: 0 });
    const them = store.get(dmThreadsAtom)[name]?.keys?.them;
    let got = keyCache.get(kid);
    if (!got) {
      got = (them?.kid === kid ? Promise.resolve(them) : api.shieldKeyHistory(kid)).then(fromWire).catch(() => {
        keyCache.delete(kid);
        return null;
      });
      keyCache.set(kid, got);
    }
    return got;
  };
}

async function quoteOf(name: string, id: number): Promise<DmReply> {
  const there = store.get(dmThreadsAtom)[name]?.lines.find((l) => l.id === id);
  if (there && (!there.lock || there.lock === 'ok'))
    return { id, from: there.from, text: there.text.slice(0, QUOTE_CHARS), images: there.images.length, video: !!there.video, audio: !!there.audio };
  const place = placeOf(name);
  const cache = shieldCacheKey();
  const hit = place && cache ? await cacheGet(cache, place, id).catch(() => null) : null;
  if (!hit) return { id, gone: true };
  return { id, from: hit.from === store.get(myIdAtom) ? (store.get(meAtom) ?? '') : name, text: hit.inner.text.slice(0, QUOTE_CHARS), images: hit.inner.images.length };
}

function mediaOf(inner: Inner, place: string | null, from: string): Partial<DmLine> {
  const parts: Record<string, SealedPart> = {};
  const add = (ref: MediaRef, kind: SealedPart['kind']) => {
    parts[ref.id] = { ref, kind };
  };
  const out: Partial<DmLine> = {};
  if (inner.images.length > 0) {
    for (const ref of inner.images) add(ref, 'image');
    out.images = inner.images.map((r) => r.id);
  }
  const v = inner.video;
  if (v?.poster) {
    add(v, 'video');
    add(v.poster, 'poster');
    out.video = { id: v.id, poster: v.poster.id, duration_ms: v.duration_ms || undefined, width: v.w || undefined, height: v.h || undefined, bytes: v.bytes };
  }
  if (inner.audio) {
    add(inner.audio, 'audio');
    out.audio = { id: inner.audio.id, duration_ms: inner.audio.duration_ms, ...(inner.audio.peaks.length > 0 ? { peaks: inner.audio.peaks } : {}) };
  }
  if (inner.embed) {
    const { url, site, title, description, color, image } = inner.embed;
    const card: LinkEmbed = { url, ...(site ? { site } : {}), ...(title ? { title } : {}), ...(description ? { description } : {}), ...(color ? { color } : {}) };
    if (image) {
      add(image, 'preview');
      card.image = { id: image.id, width: image.w || 1200, height: image.h || 630 };
    }
    out.embed = card;
  }
  if (place && Object.keys(parts).length > 0) out.sealedMedia = { place, from, parts } satisfies SealedMedia;
  return out;
}

async function shownOf(name: string, inner: Inner, from: string): Promise<Partial<DmLine>> {
  return {
    text: inner.text,
    ...(inner.mentions.length > 0 ? { mentions: inner.mentions } : {}),
    reply: inner.reply && typeof inner.reply.id === 'number' ? await quoteOf(name, inner.reply.id) : null,
    ...mediaOf(inner, placeOf(name), from)
  };
}

function withoutHiddenCard(line: DmLine, shown: Partial<DmLine>): Partial<DmLine> {
  if (!line.embedHidden || !shown.embed) return shown;
  const rest = { ...shown };
  delete rest.embed;
  return rest;
}

async function openLine(name: string, line: DmLine): Promise<Partial<DmLine> | null> {
  if (!line.sealed) return null;
  const me = store.get(meAtom);
  const myId = store.get(myIdAtom);
  const signer = shieldSigner();
  const cache = shieldCacheKey();
  if (!signer || !cache || !myId) return { lock: 'locked' };
  const peerId = peerIdOf(name);
  if (!peerId) return null;
  const place = dmPlace(myId, peerId);
  const rowFrom = line.from === me ? myId : peerId;
  const mid = (line.sealed as { mid?: unknown }).mid;
  if (!line.notice) {
    const hit = await cacheGet(cache, place, line.id).catch(() => null);
    if (hit && hit.mid === mid && hit.from === rowFrom) return { ...withoutHiddenCard(line, await shownOf(name, hit.inner, rowFrom)), lock: 'ok' };
  }
  const opened = await openEnvelope(line.sealed, { me: signer, thread: [myId, peerId], rowFrom, senderKey: senderKeyFor(name) });
  if (opened.state !== 'ok') return { lock: opened.state };
  const book = await seenBook(opened.from);
  const seen = seenCheck(book, opened.mid, line.id);
  if (seen === 'swapped') patchThread(name, { flagged: true });
  if (seen === 'swapped' || seen === 'replay') return { lock: 'bad' };
  if (seen === 'new') {
    seenAdd(book, opened.mid, line.id);
    void keepSeen(opened.from, book);
  }
  const skew = Math.abs(opened.ts - line.at) > SKEW_MS ? { skew: true } : {};
  if (line.notice) {
    const want = line.notice === 'shield_on' ? 'on' : 'off';
    return opened.inner.kind === 'control' && opened.inner.control?.shield === want ? { lock: 'ok', ...skew } : { lock: 'bad' };
  }
  if (opened.inner.kind !== 'text') return { lock: 'bad' };
  await cachePut(cache, place, { id: line.id, from: rowFrom, at: line.at, mid: opened.mid, inner: opened.inner }).catch(() => undefined);
  return { ...withoutHiddenCard(line, await shownOf(name, opened.inner, rowFrom)), lock: 'ok', ...skew };
}

export async function openLast(name: string, line: DmLine) {
  const shown = await openLine(name, line).catch(() => ({ lock: 'bad' as const }));
  if (!shown) return;
  store.set(
    dmsAtom,
    store.get(dmsAtom).map((d) => (d.name === name && d.last?.id === line.id ? { ...d, last: { ...d.last, ...shown } } : d))
  );
}

const opening = new Set<string>();

export async function openThread(name: string): Promise<void> {
  const ready = store.get(shieldStateAtom) === 'ready';
  const todo = (store.get(dmThreadsAtom)[name]?.lines ?? []).filter((l) => l.sealed && (l.lock === 'pending' || (ready && l.lock === 'locked'))).reverse();
  for (const line of todo) {
    const key = `${name}:${line.id}`;
    if (opening.has(key)) continue;
    opening.add(key);
    try {
      const shown = await openLine(name, line).catch(() => ({ lock: 'bad' as const }));
      if (!shown) continue;
      patchLine(name, line.id, (l) => ({ ...l, ...shown }));
      const dm = find(name);
      if (dm?.last?.id === line.id) store.set(dmsAtom, store.get(dmsAtom).map((d) => (d === dm ? { ...d, last: { ...dm.last!, ...shown } } : d)));
    } finally {
      opening.delete(key);
    }
  }
}

export async function searchHere(name: string, q: string): Promise<DmLine[]> {
  const cache = shieldCacheKey();
  const place = placeOf(name);
  if (!cache || !place) return [];
  const parsed = parseLocalSearch(q);
  if ('error' in parsed) return [];
  const myId = store.get(myIdAtom);
  const me = store.get(meAtom) ?? '';
  const all = await cacheAll(cache, place).catch(() => []);
  const entries = all.map((c) => ({ id: c.id, from: c.from === myId ? me : name, at: c.at, text: c.inner.text, images: c.inner.images.length, video: !!c.inner.video, mentions: c.inner.mentions }));
  return searchLocal(entries, parsed.search).map((e) => ({
    id: e.id,
    from: e.from,
    at: e.at,
    text: e.text,
    images: [],
    sealed: true,
    lock: 'ok' as const,
    ...(e.mentions.length > 0 ? { mentions: e.mentions } : {})
  }));
}

export function forgetLine(name: string, id: number) {
  const place = placeOf(name);
  if (place) void cacheDel(place, id).catch(() => undefined);
}
