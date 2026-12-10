export const CHUNK_RELOAD_KEY = 'chunk-reload-at';
export const CHUNK_RELOAD_QUIET_MS = 30_000;

const CHUNK_FAILURES = [
  /importing a module script failed/i,
  /failed to fetch dynamically imported module/i,
  /error loading dynamically imported module/i,
  /unable to preload css/i
];

export function isChunkLoadError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  return CHUNK_FAILURES.some((failure) => failure.test(message));
}

export interface ReloadStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function claimChunkReload(store: ReloadStore, now: number): boolean {
  try {
    const last = Number(store.getItem(CHUNK_RELOAD_KEY));
    if (Number.isFinite(last) && last > 0 && now - last < CHUNK_RELOAD_QUIET_MS) return false;
    store.setItem(CHUNK_RELOAD_KEY, String(now));
    return true;
  } catch {
    return false;
  }
}

export type ChunkEvent = 'chunk_reload' | 'chunk_stuck';

export const CLIENT_EVENTS_URL = '/api/client-events';

export function chunkEventFor(err: unknown, store: ReloadStore, now: number): ChunkEvent | null {
  if (!isChunkLoadError(err)) return null;
  return claimChunkReload(store, now) ? 'chunk_reload' : 'chunk_stuck';
}

export function clientEventBody(kind: ChunkEvent, build: string): string {
  return JSON.stringify({ build: build.slice(0, 40), kind });
}

export function sendClientEvent(kind: ChunkEvent, build: string, send: (url: string, body: string) => boolean): boolean {
  try {
    return send(CLIENT_EVENTS_URL, clientEventBody(kind, build));
  } catch {
    return false;
  }
}

let stuckSent = false;

function beacon(kind: ChunkEvent): void {
  if (kind === 'chunk_stuck') {
    if (stuckSent) return;
    stuckSent = true;
  }
  sendClientEvent(kind, __BUILD__, (url, body) => navigator.sendBeacon(url, body));
}

export function preloadFailure(event: Event): unknown {
  return (event as Event & { payload?: unknown }).payload;
}

export const REFETCH_WAIT_MS = 4000;

export function sameOriginAssets(urls: Iterable<string>, origin: string): string[] {
  const out = new Set<string>();
  for (const url of urls) {
    try {
      const parsed = new URL(url, origin);
      if (parsed.origin === origin && parsed.pathname.startsWith('/assets/')) out.add(parsed.href);
    } catch {
      continue;
    }
  }
  return [...out];
}

function loadedAssets(): string[] {
  const links = [...document.querySelectorAll<HTMLLinkElement>('link[rel="modulepreload"], link[rel="stylesheet"]')].map((link) => link.href);
  const scripts = [...document.querySelectorAll<HTMLScriptElement>('script[type="module"][src]')].map((script) => script.src);
  return sameOriginAssets([...links, ...scripts], location.origin);
}

export async function reloadOnChunkError(err: unknown): Promise<boolean> {
  const event = chunkEventFor(err, sessionStorage, Date.now());
  if (!event) return false;
  beacon(event);
  if (event === 'chunk_stuck') return false;
  const refetch = Promise.allSettled(
    loadedAssets().map((url) => fetch(url, { cache: 'reload', credentials: 'same-origin' }).then((response) => response.arrayBuffer()))
  );
  await Promise.race([refetch, new Promise((resolve) => setTimeout(resolve, REFETCH_WAIT_MS))]);
  location.reload();
  return true;
}

export function installChunkReload(target: Window = window): void {
  target.addEventListener('vite:preloadError', (event) => void reloadOnChunkError(preloadFailure(event)));
}
