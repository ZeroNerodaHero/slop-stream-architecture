export type ChatMode = 'everyone' | 'accounts' | 'followers';
export const ACCOUNTS_ONLY = 'chat is accounts only · log in';
export const FOLLOWERS_ONLY = 'chat is followers only · follow to talk';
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
  return raw === 'accounts' || raw === 'followers' ? raw : 'everyone';
}

export function blockedWords(mode: ChatMode, account: boolean, follows: boolean): string | null {
  if (mode === 'everyone') return null;
  if (!account) return ACCOUNTS_ONLY;
  return mode === 'followers' && !follows ? FOLLOWERS_ONLY : null;
}
