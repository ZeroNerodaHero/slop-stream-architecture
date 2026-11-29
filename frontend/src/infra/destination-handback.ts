export const HANDBACK_CHANNEL = 'destination-connect';
export const HANDBACK_MARK = 'destination.connect';
export const HANDBACK_FRESH_MS = 15 * 60_000;
export const HANDBACK_PAGE = '/live';

export interface Landing {
  ok: string | null;
  error: string | null;
}

export interface Handback extends Landing {
  kind: 'result';
  id: string;
}

export interface HandbackAck {
  kind: 'ack';
  id: string;
}

export function wordsOf({ ok, error }: Landing): string {
  return error ?? (ok ? `${ok} connected` : '');
}

export function landingOf(pathname: string, search: string): Landing | null {
  if (pathname !== HANDBACK_PAGE) return null;
  const q = new URLSearchParams(search);
  const ok = q.get('destination');
  const error = q.get('destination_error');
  if (!ok && !error) return null;
  return { ok, error };
}

export function markFresh(raw: string | null, now: number): boolean {
  if (!raw) return false;
  const at = Number(raw);
  return Number.isFinite(at) && at <= now && now - at < HANDBACK_FRESH_MS;
}

const text = (v: unknown): v is string | null => v === null || typeof v === 'string';

export function handbackOf(data: unknown): Handback | null {
  if (!data || typeof data !== 'object') return null;
  const m = data as Record<string, unknown>;
  if (m.kind !== 'result' || typeof m.id !== 'string' || !m.id) return null;
  if (!text(m.ok) || !text(m.error) || (!m.ok && !m.error)) return null;
  return { kind: 'result', id: m.id, ok: m.ok, error: m.error };
}

export function ackOf(data: unknown, id: string): boolean {
  if (!data || typeof data !== 'object') return false;
  const m = data as Record<string, unknown>;
  return m.kind === 'ack' && m.id === id;
}
