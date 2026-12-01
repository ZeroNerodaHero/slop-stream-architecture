export interface FleetMe {
  fleet: true;
  name: string | null;
  csrf?: string;
  login?: boolean;
}

export interface HostNumbers {
  at?: string;
  cpu_pct?: number | null;
  mem_used?: number | null;
  mem_total?: number | null;
  problems?: string[];
}

export type MachineState = 'online' | 'offline-expected' | 'unreachable' | 'unknown';

export interface Machine {
  name: string;
  ip: string;
  trusted: boolean;
  state: MachineState;
  services: string[];
  last_seen: number | null;
  host: HostNumbers | null;
}

export interface FleetContainer {
  id: string;
  name: string;
  service: string;
  image: string;
  state: string;
  status: string;
  shell?: boolean;
  cpu_pct?: number | null;
  mem_bytes?: number | null;
  rx_bps?: number | null;
  tx_bps?: number | null;
  restarts?: number | null;
}

export type ContainerAction = 'start' | 'stop' | 'restart';

export class FleetError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

let csrf = '';

export function setCsrf(token: string | undefined) {
  csrf = token ?? '';
}

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.method && init.method !== 'GET') {
    headers.set('content-type', 'application/json');
    if (csrf) headers.set('x-fleet-csrf', csrf);
  }
  const res = await fetch(path, { ...init, headers, credentials: 'same-origin', cache: 'no-store' });
  const type = res.headers.get('content-type') ?? '';
  const body: unknown = type.includes('application/json') ? await res.json() : null;
  if (!res.ok) {
    const msg = body && typeof body === 'object' && 'error' in body ? String((body as { error: unknown }).error) : `${res.status}`;
    throw new FleetError(msg, res.status);
  }
  return body as T;
}

export async function fleetMe(): Promise<FleetMe | null> {
  try {
    const me = await call<FleetMe | null>('/fleet/api/me');
    if (!me || me.fleet !== true) return null;
    setCsrf(me.csrf);
    return me;
  } catch {
    return null;
  }
}

export async function fleetLogin(name: string, password: string, code: string): Promise<FleetMe> {
  const r = await call<{ name: string; csrf: string }>('/fleet/api/login', { method: 'POST', body: JSON.stringify({ name, password, code }) });
  setCsrf(r.csrf);
  return { fleet: true, name: r.name, csrf: r.csrf };
}

export async function fleetLogout(): Promise<void> {
  await call('/fleet/api/logout', { method: 'POST', body: '{}' });
  setCsrf('');
}

export function machines(): Promise<{ machines: Machine[] }> {
  return call('/fleet/api/machines');
}

export function containers(machine: string): Promise<{ machine: string; containers: FleetContainer[] }> {
  return call(`/fleet/api/machines/${encodeURIComponent(machine)}/containers`);
}

export function act(machine: string, id: string, what: ContainerAction): Promise<{ ok: boolean }> {
  return call(`/fleet/api/machines/${encodeURIComponent(machine)}/containers/${encodeURIComponent(id)}/${what}`, { method: 'POST', body: '{}' });
}

export async function execTicket(machine: string, container: string): Promise<string> {
  const r = await call<{ ticket: string }>('/fleet/api/exec-ticket', { method: 'POST', body: JSON.stringify({ machine, container }) });
  return r.ticket;
}

export function execUrl(ticket: string, loc: Location = window.location): string {
  const proto = loc.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${loc.host}/fleet/api/exec?ticket=${encodeURIComponent(ticket)}`;
}

export function bytes(n: number | null | undefined): string {
  if (n === null || n === undefined) return '—';
  const units = ['b', 'kb', 'mb', 'gb', 'tb'];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v < 10 && i > 0 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

export function rate(bps: number | null | undefined): string {
  if (bps === null || bps === undefined) return '—';
  if (bps < 1000) return `${Math.round(bps)} b/s`;
  if (bps < 1_000_000) return `${(bps / 1000).toFixed(1)} kb/s`;
  return `${(bps / 1_000_000).toFixed(1)} mb/s`;
}

export function pct(p: number | null | undefined): string {
  return p === null || p === undefined ? '—' : `${p.toFixed(p < 10 ? 1 : 0)}%`;
}

export function seen(lastSeen: number | null, nowSecs: number): string {
  if (lastSeen === null) return 'never';
  const s = Math.max(0, nowSecs - lastSeen);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

export const STATE_WORD: Record<MachineState, string> = {
  online: 'online',
  'offline-expected': 'off on purpose',
  unreachable: 'unreachable',
  unknown: 'checking'
};
