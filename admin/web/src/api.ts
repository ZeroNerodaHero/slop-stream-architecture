export const MAIN_SITE = 'https://nodentity.xyz';

export interface Me {
  user: string | null;
}

export interface UserRow {
  id: string;
  name: string;
  created_at: string;
  test: boolean;
  janny: boolean;
  providers: string[];
  last_active: string | null;
  here: boolean;
  avatar: number | null;
}

export interface SiteStats {
  online: number;
  live: number | null;
  watching: number | null;
  voice: number | null;
}

export interface GroupRow {
  name: string;
  title: string | null;
  tag: number | null;
  badge: string;
  color: string;
  created_at: string;
  public: boolean;
  adult: boolean;
  members: number;
  owners: string[];
  icon: number | null;
}

export function avatarUrl(name: string, version: number | null): string | null {
  return version == null ? null : `${MAIN_SITE}/api/streamers/${encodeURIComponent(name)}/avatar?v=${version}`;
}

export function groupIconUrl(name: string, version: number | null): string | null {
  return version == null ? null : `${MAIN_SITE}/api/groups/${encodeURIComponent(name)}/icon?v=${version}`;
}

export interface Role {
  id: string;
  name: string;
  color: string;
}

export interface Membership {
  name: string;
  title: string | null;
  badge: string;
  color: string;
  icon: number | null;
  owner: boolean;
  primary: boolean;
  joined_at: string;
  roles: Role[];
}

export interface Person {
  id: string;
  name: string;
  avatar: number | null;
}

export interface AuditLine {
  at: string;
  actor: string;
  action: string;
  group?: string;
  role?: string;
  from?: number | null;
  to?: number | null;
}

export type AuditKind = 'cap' | 'login' | 'admins';

export interface AuditEntry {
  id: number;
  at?: string;
  actor?: string;
  action?: string;
  target_id?: string;
  target_name?: string;
  group?: string;
  from?: number | null;
  to?: number | null;
  default?: number;
  owned?: number;
  username?: string;
  admin_id?: string;
  attempt?: string;
  reason?: string;
}

export interface AdminRow {
  id: string;
  username: string;
  created_at: string;
  created_by: string;
  last_login_at: string | null;
  password_set_at: string;
  revoked_at: string | null;
  revoked_by: string | null;
}

export interface AdminList {
  rows: AdminRow[];
  env: string | null;
  me: string | null;
}

export interface NewPassword {
  id: string;
  username: string;
  password: string;
}

export interface AuditPage {
  rows: AuditEntry[];
  more: boolean;
  actors: string[];
}

export const AUDIT_EVENT = 'admin:audit';

export interface UserDetail {
  user: {
    id: string;
    name: string;
    bio: string;
    about: string;
    status: string;
    offline_note: string;
    created_at: string;
    renamed_at: string | null;
    offline_at: string | null;
    last_seen: string | null;
    test: boolean;
    chat_mode: string;
    external_chat: string;
    avatar: number | null;
    janny_since: string | null;
    groups_cap: number | null;
  };
  groups_cap_default: number;
  owned_groups: number;
  oauth: { provider: string; display_name: string | null; email: string | null; linked_at: string }[];
  primary: string | null;
  groups: Membership[];
  bans: { group: string; reason: string; at: string; by: string | null }[];
  timeouts: { group: string; until: string; reason: string }[];
  stream_bans: { stream: string; reason: string; at: string }[];
  stream_timeouts: { stream: string; until: string; reason: string }[];
  mod_of: Person[];
  stream: { live: boolean; sessions: number; last_started: string | null; peak_viewers: number; destinations: { platform: string; name: string | null; enabled: boolean }[] };
  counts: { messages: number; dms_sent: number; dms_received: number; followers: number; following: number; groups: number };
  audit: AuditLine[];
}

export interface GroupMember {
  id: string;
  name: string;
  avatar: number | null;
  owner: boolean;
  primary: boolean;
  joined_at: string;
  roles: Role[];
}

export interface GroupDetail {
  group: {
    name: string;
    title: string | null;
    tag: number | null;
    badge: string;
    color: string;
    created_at: string;
    public: boolean;
    adult: boolean;
    tab_title: string | null;
    icon: number | null;
  };
  owners: { id: string; name: string; avatar: number | null }[];
  counts: {
    members: number;
    owners: number;
    primaries: number;
    joined_week: number;
    text_channels: number;
    voice_channels: number;
    messages: number;
    messages_day: number;
    messages_week: number;
    posters_week: number;
    emotes: number;
    roles: number;
    bans: number;
    timeouts: number;
  };
  last_message: string | null;
  messages_capped: boolean;
  members: GroupMember[];
  members_capped: boolean;
  channels: { name: string; kind: string; created_at: string; messages: number; last_at: string | null }[];
  roles: (Role & { members: number })[];
  emotes: { id: string; name: string; created_at: string; by: string | null }[];
}

export function emoteUrl(id: string): string {
  return `${MAIN_SITE}/api/emotes/${encodeURIComponent(id)}`;
}

export interface Page<T> {
  rows: T[];
  page: number;
  more: boolean;
}

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly need: string | null
  ) {
    super(message);
  }
}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, { credentials: 'same-origin', ...init, headers: { 'content-type': 'application/json', ...init?.headers } });
  if (res.status === 204) return undefined as T;
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(body?.error ?? 'something went wrong', res.status, body?.need ?? null);
  return body as T;
}

export const getMe = () => call<Me>('/api/me');
export const logIn = (username: string, password: string) => call<Me>('/api/login', { method: 'POST', body: JSON.stringify({ username, password }) });
export const logOut = () => call<void>('/api/logout', { method: 'POST' });
export const searchUsers = (q: string, page: number) => call<Page<UserRow>>(`/api/users?${new URLSearchParams({ q, page: String(page) })}`);
export const searchGroups = (q: string, page: number) => call<Page<GroupRow>>(`/api/groups?${new URLSearchParams({ q, page: String(page) })}`);
export const getUser = (id: string) => call<UserDetail>(`/api/users/${encodeURIComponent(id)}`);
export const setGroupsCap = (id: string, cap: number | null) =>
  call<{ groups_cap: number | null; default: number }>(`/api/users/${encodeURIComponent(id)}/groups-cap`, { method: 'PUT', body: JSON.stringify({ cap }) }).finally(() =>
    window.dispatchEvent(new Event(AUDIT_EVENT))
  );
export const getAudit = (q: { before?: number; actor?: string; kind?: AuditKind }) => {
  const p = new URLSearchParams();
  if (q.before) p.set('before', String(q.before));
  if (q.actor) p.set('actor', q.actor);
  if (q.kind) p.set('kind', q.kind);
  return call<AuditPage>(`/api/audit?${p}`);
};
export const getSite = () => call<SiteStats>('/api/site');
const audited = <T,>(p: Promise<T>) => p.finally(() => window.dispatchEvent(new Event(AUDIT_EVENT)));
export const listAdmins = () => call<AdminList>('/api/admins');
export const addAdmin = (username: string) => audited(call<NewPassword>('/api/admins', { method: 'POST', body: JSON.stringify({ username }) }));
export const resetAdmin = (id: string) => audited(call<NewPassword>(`/api/admins/${encodeURIComponent(id)}/password`, { method: 'POST' }));
export const revokeAdmin = (id: string) => audited(call<{ id: string; revoked: boolean }>(`/api/admins/${encodeURIComponent(id)}/revoke`, { method: 'POST' }));
export const getGroup = (name: string) => call<GroupDetail>(`/api/groups/${encodeURIComponent(name)}`);

export type Range = '24h' | '7d' | '30d';

export type CountedKey = 'signups' | 'groups' | 'joins' | 'follows' | 'links' | 'channels' | 'emotes' | 'bans' | 'stream_bans' | 'destinations' | 'streams';

export interface Overview {
  range: Range;
  start: number;
  step: number;
  n: number;
  series: Record<CountedKey | 'live' | 'peak_viewers', number[]>;
  cumulative: Record<'signups' | 'groups' | 'joins' | 'follows' | 'channels' | 'emotes' | 'streams', number[]>;
  messages: { per: number[]; rooms: number; floor: boolean } | null;
  totals: {
    users: number;
    real_users: number;
    groups: number;
    joins: number;
    follows: number;
    dms: number;
    messages: number;
    streams: number;
    live_now: number;
    active_24h: number;
    active_7d: number;
    channels: number;
    emotes: number;
  };
}

export const getOverview = (range: Range) => call<Overview>(`/api/overview?${new URLSearchParams({ range, tz: String(-new Date().getTimezoneOffset()) })}`);
