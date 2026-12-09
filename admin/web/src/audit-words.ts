import type { AuditEntry } from './api';

function capText(n: number | null | undefined, fallback: number | undefined): string {
  if (n != null) return String(n);
  return fallback == null ? 'default' : String(fallback);
}

export function actionWords(a: AuditEntry): string {
  switch (a.action) {
    case 'groups_cap.set':
      return a.to == null ? `group cap ${capText(a.from, a.default)} → default` : `group cap ${capText(a.from, a.default)} → ${a.to}`;
    case 'groups_cap.refused':
      return `group cap ${capText(a.from, a.default)} → ${capText(a.to, a.default)}`;
    case 'login':
      return 'logged in';
    case 'logout':
      return 'logged out';
    case 'login.failed':
      return a.username ? `login failed as ${a.username}` : 'login failed';
    case 'group.add':
      return `added to ${a.group ?? 'a group'}`;
    case 'group.remove':
      return `removed from ${a.group ?? 'a group'}`;
    case 'admin.created':
      return `added admin ${a.target_name ?? ''}`.trim();
    case 'admin.password_reset':
      return `new password for ${a.target_name ?? 'an admin'}`;
    case 'admin.revoked':
      return `revoked admin ${a.target_name ?? ''}`.trim();
    case 'admin.refused':
      return a.reason ?? 'admin change refused';
    default:
      return (a.action ?? 'unknown').replace(/[._]/g, ' ');
  }
}

export function refused(a: AuditEntry): boolean {
  return a.action === 'groups_cap.refused' || a.action === 'login.failed' || a.action === 'admin.refused';
}

export function actorOf(a: AuditEntry): string {
  return a.actor || 'unknown';
}

export function exact(at: string | undefined): string {
  if (!at) return 'unknown time';
  return new Date(at).toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit' });
}

export function ago(at: string | undefined, now: number = Date.now()): string {
  if (!at) return '?';
  const s = Math.max(0, Math.round((now - new Date(at).getTime()) / 1000));
  if (s < 60) return 'now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.round(h / 24);
  if (d < 30) return `${d}d ago`;
  return new Date(at).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}
