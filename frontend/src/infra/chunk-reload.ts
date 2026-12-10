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

export function claimReloadFor(err: unknown, store: ReloadStore, now: number): boolean {
  return isChunkLoadError(err) && claimChunkReload(store, now);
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
  if (!claimReloadFor(err, sessionStorage, Date.now())) return false;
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
