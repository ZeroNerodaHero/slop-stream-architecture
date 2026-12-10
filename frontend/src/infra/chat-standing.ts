export type ChatMode = 'everyone' | 'accounts' | 'followers' | 'followers_1h';
export const ACCOUNTS_ONLY = 'chat is accounts only · log in';
export const FOLLOWERS_ONLY = 'chat is followers only · follow to talk';
export const FOLLOW_AGE = 'follow for 1h to chat';
export const FOLLOW_AGE_MS = 3_600_000;
export const BANNED_WORDS = "you're banned from this chat";

export interface ChatStanding {
  banned: boolean;
  until: number;
  reason: string;
}

export function standingOf(raw: unknown, now = Date.now()): ChatStanding | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as { banned?: unknown; timeout_ms?: unknown; reason?: unknown };
  const reason = typeof r.reason === 'string' ? r.reason : '';
  if (r.banned === true) return { banned: true, until: 0, reason };
  if (typeof r.timeout_ms === 'number' && r.timeout_ms > 0) return { banned: false, until: now + r.timeout_ms, reason };
  return null;
}

export function standingLeft(standing: ChatStanding, now: number): number {
  return standing.banned ? 0 : Math.max(0, Math.ceil((standing.until - now) / 1000));
}

export function standingClock(secs: number): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = secs % 60;
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

export function standingWords(standing: ChatStanding, now: number): string {
  return standing.banned ? BANNED_WORDS : `timed out · ${standingClock(standingLeft(standing, now))} left`;
}

export function chatModeOf(raw: unknown): ChatMode {
  return raw === 'accounts' || raw === 'followers' || raw === 'followers_1h' ? raw : 'everyone';
}

export function followAgeLeft(followedAt: number | null, now: number): number | null {
  if (followedAt === null || !Number.isFinite(followedAt)) return null;
  return Math.max(0, followedAt + FOLLOW_AGE_MS - now);
}

export type ChatBlock = { kind: 'accounts' } | { kind: 'followers' } | { kind: 'age'; until: number | null };

export function chatBlockOf(mode: ChatMode, account: boolean, followedAt: number | null, now = Date.now()): ChatBlock | null {
  if (mode === 'everyone') return null;
  if (!account) return { kind: 'accounts' };
  if (mode === 'followers') return followedAt === null ? { kind: 'followers' } : null;
  if (mode !== 'followers_1h') return null;
  const left = followAgeLeft(followedAt, now);
  if (left === null) return { kind: 'age', until: null };
  return left > 0 ? { kind: 'age', until: now + left } : null;
}

export function blockedWords(mode: ChatMode, account: boolean, followedAt: number | null, now = Date.now()): string | null {
  if (mode === 'everyone') return null;
  if (!account) return ACCOUNTS_ONLY;
  if (mode === 'followers') return followedAt === null ? FOLLOWERS_ONLY : null;
  if (mode !== 'followers_1h') return null;
  const left = followAgeLeft(followedAt, now);
  if (left === null) return FOLLOW_AGE;
  return left > 0 ? `${FOLLOW_AGE} · ${Math.ceil(left / 60_000)}m left` : null;
}
