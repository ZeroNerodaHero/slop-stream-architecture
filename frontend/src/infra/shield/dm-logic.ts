export type SealedState = 'pending' | 'ok' | 'locked' | 'bad' | 'update' | 'nokey';
export type DmNotice = 'shield_on' | 'shield_off' | 'shield_nudge';

export const PLACEHOLDER: Record<Exclude<SealedState, 'ok'>, string> = {
  pending: '🔒 decrypting…',
  locked: '🔒 enter your 12 words to read',
  bad: "🔒 couldn't verify this message",
  update: '🔒 update the app to read this',
  nokey: '🔒 sent for an older key'
};

export const GROUP_NOKEY = '🔒 sent before you joined';

export const TAP_TO_UNLOCK = '🔒 locked. tap to unlock';

export const MEDIA_BAD = "🔒 media couldn't be verified";
export const MEDIA_REMOVED = 'media removed';
export const MAX_BLOBS = 14;

export const PRIVATE_PREVIEW = 'private message';
export const NO_MEDIA = 'no media in private chats yet';
export const KEYS_CHANGED = 'keys changed. tap send again';

export const isNotice = (x: unknown): x is DmNotice => x === 'shield_on' || x === 'shield_off' || x === 'shield_nudge';

export const OPTIN_SUBTEXT = 'by turning this on, you are encrypting this conversation. you need to authenticate on other devices to read this conversation';
export const OPTIN_ON_WORDS = 'shield on · encrypted from here';

export type OptinMode = 'none' | 'legacy' | 'request' | 'pending-mine' | 'pending-theirs' | 'on';

type OptinShield = { on: boolean; optin?: boolean; pending?: { by: string } | null };

export function optinMode(optin: boolean, shield: OptinShield | undefined, me: string | null | undefined): OptinMode {
  if (!shield) return 'none';
  if (!optin || !shield.optin) return 'legacy';
  if (shield.on) return 'on';
  if (!shield.pending) return 'request';
  return shield.pending.by === me ? 'pending-mine' : 'pending-theirs';
}

export type ShieldReqFrame = { from: string; to: string; by: string | null; at: number | null; state: 'pending' | 'none' | 'on' };

export function pendingFromFrame(frame: ShieldReqFrame): { by: string; at: number } | null {
  return frame.state === 'pending' && frame.by ? { by: frame.by, at: frame.at ?? Date.now() } : null;
}

export function noticeWords(notice: DmNotice, from: string, me: string | null | undefined, optin = false): string {
  const who = from === me ? 'you' : from;
  if (notice === 'shield_on' && optin) return OPTIN_ON_WORDS;
  if (notice === 'shield_on') return `${who} turned on private messages`;
  if (notice === 'shield_off') return `${who} turned off private messages`;
  return from === me ? 'you asked to chat privately' : `${from} wants to chat privately`;
}

export const SEALED_ELSEWHERE = 'encrypted on another device';
export const UNSEALED_MARK = 'unencrypted';

export const plainHere = (state: string): boolean => state === 'locked' || state === 'off' || state === 'unsupported';

export function sendRoute(shieldOn: boolean, media: boolean, mediaOn = false, sealsHere = true): 'sealed' | 'plain' | 'unsealed' | 'refuse' {
  if (!shieldOn) return 'plain';
  if (!sealsHere) return media ? 'refuse' : 'unsealed';
  return media && !mediaOn ? 'refuse' : 'sealed';
}

export function rawSealed(sealed: unknown): string {
  if (!sealed || typeof sealed !== 'object') return '';
  const ct = (sealed as { ct?: unknown }).ct;
  if (typeof ct === 'string' && ct) return ct;
  try {
    return JSON.stringify(sealed);
  } catch {
    return '';
  }
}

export type BlobCount = { images: number; video: boolean; poster: boolean; audio: boolean; preview: boolean };

export function fitBlobs(c: BlobCount, max = MAX_BLOBS): { preview: boolean } | null {
  const fixed = c.images + (c.video ? 1 : 0) + (c.poster ? 1 : 0) + (c.audio ? 1 : 0);
  if (fixed > max) return null;
  return { preview: c.preview && fixed + 1 <= max };
}

export type SeenBook = { byMid: Map<string, number>; byRow: Map<number, string>; order: string[] };

export const SEEN_KEEP = 5000;

export const newSeenBook = (pairs: readonly (readonly [string, number])[] = []): SeenBook => {
  const book: SeenBook = { byMid: new Map(), byRow: new Map(), order: [] };
  for (const [mid, row] of pairs) seenAdd(book, mid, row);
  return book;
};

export function seenCheck(book: SeenBook, mid: string, row: number): 'new' | 'same' | 'replay' | 'swapped' {
  const hadMid = book.byRow.get(row);
  if (hadMid !== undefined && hadMid !== mid) return 'swapped';
  const hadRow = book.byMid.get(mid);
  if (hadRow === undefined) return 'new';
  return hadRow === row ? 'same' : 'replay';
}

export function seenAdd(book: SeenBook, mid: string, row: number, keep = SEEN_KEEP): void {
  if (book.byMid.has(mid)) return;
  book.byMid.set(mid, row);
  book.byRow.set(row, mid);
  book.order.push(mid);
  while (book.order.length > keep) {
    const old = book.order.shift()!;
    const oldRow = book.byMid.get(old);
    book.byMid.delete(old);
    if (oldRow !== undefined && book.byRow.get(oldRow) === old) book.byRow.delete(oldRow);
  }
}

export const seenPairs = (book: SeenBook): [string, number][] => book.order.map((mid) => [mid, book.byMid.get(mid) ?? 0]);

type WindowLine = { id: number; sealed?: unknown; notice?: DmNotice | null; call?: unknown; kind?: string };

export function isMyPlaintext(line: WindowLine & { from: string }, me: string): boolean {
  return line.from === me && !line.sealed && !line.notice && !line.call;
}

export function withoutLines<T extends { id: number; reply?: { id: number; gone?: boolean } | null }>(lines: readonly T[], ids: ReadonlySet<number>): T[] {
  return lines.filter((l) => !ids.has(l.id)).map((l) => (l.reply && ids.has(l.reply.id) && !l.reply.gone ? { ...l, reply: { id: l.reply.id, gone: true } } : l));
}

export function unencryptedIds(lines: readonly WindowLine[], onNow: boolean): Set<number> {
  const firstFlip = lines.find((l) => l.notice === 'shield_on' || l.notice === 'shield_off');
  let on = firstFlip ? firstFlip.notice === 'shield_off' : onNow;
  const out = new Set<number>();
  for (const line of lines) {
    if (line.notice === 'shield_on') on = true;
    else if (line.notice === 'shield_off') on = false;
    else if (on && !line.notice && !line.sealed && !line.call && line.kind !== 'mascot') out.add(line.id);
  }
  return out;
}

export function mentionsOf(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/(?:^|[^\p{L}\p{N}_])@([a-z0-9_-]{1,32})(?![a-z0-9_-])/giu)) {
    const name = m[1]!.toLowerCase();
    if (!out.includes(name)) out.push(name);
    if (out.length >= 20) break;
  }
  return out;
}

export const SKEW_MS = 24 * 60 * 60 * 1000;

export const keysChangedOf = (data: unknown): { me: unknown; them: unknown } | null => {
  if (!data || typeof data !== 'object') return null;
  const d = data as { error?: unknown; keys?: unknown };
  if (d.error !== 'keys changed' || !d.keys || typeof d.keys !== 'object') return null;
  const keys = d.keys as { me?: unknown; them?: unknown };
  return { me: keys.me ?? null, them: keys.them ?? null };
};
