export const MAIN_SITE = 'https://nodentity.xyz';
export const ENTER_URL = `${MAIN_SITE}/api/admin-site/enter`;

export interface Me {
  gate: boolean;
  user: { id: string; name?: string } | null;
  admin: boolean;
}

export interface UserRow {
  id: string;
  name: string;
  created_at: string;
  test: boolean;
  owned_groups: number;
  groups: number;
  janny: boolean;
  admin: boolean;
  providers: string[];
  emails: string[];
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
export const openGate = (password: string) => call<void>('/api/gate', { method: 'POST', body: JSON.stringify({ password }) });
export const logOut = () => call<void>('/api/logout', { method: 'POST' });
export const searchUsers = (q: string, page: number) => call<Page<UserRow>>(`/api/users?${new URLSearchParams({ q, page: String(page) })}`);
export const searchGroups = (q: string, page: number) => call<Page<GroupRow>>(`/api/groups?${new URLSearchParams({ q, page: String(page) })}`);
