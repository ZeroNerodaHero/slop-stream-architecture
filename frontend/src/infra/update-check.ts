export const POLL_MS = 5 * 60 * 1000;
const MIN_GAP_MS = 15 * 1000;

const MB = 1024 * 1024;

export type InstallStep = { phase: 'downloading'; done: number; total: number | null } | { phase: 'installing' } | { phase: 'restarting' };

export type DownloadEvent = { event: 'Started'; data: { contentLength?: number } } | { event: 'Progress'; data: { chunkLength: number } } | { event: 'Finished' };

export const FIRST_STEP: InstallStep = { phase: 'downloading', done: 0, total: null };

export interface NativeUpdate {
  version: string;
  install: (onStep: (step: InstallStep) => void) => Promise<void>;
}

export function newerBuild(running: string, body: unknown): string | null {
  if (running === 'dev' || !body || typeof body !== 'object') return null;
  const build = (body as { build?: unknown }).build;
  if (typeof build !== 'string' || build === '' || build === 'dev') return null;
  return build === running ? null : build;
}

export function megabytes(bytes: number): string {
  return (Math.max(0, bytes) / MB).toFixed(1);
}

export function downloadShare(done: number, total: number | null): number | null {
  if (!total || total <= 0) return null;
  return Math.min(1, Math.max(0, done / total));
}

export function downloadPercent(done: number, total: number | null): number | null {
  const share = downloadShare(done, total);
  return share === null ? null : Math.floor(share * 100);
}

export function sizeText(done: number, total: number | null): string {
  if (!total || total <= 0) return `${megabytes(done)} MB`;
  return `${megabytes(Math.min(done, total))} MB of ${megabytes(total)} MB`;
}

export function progressText(done: number, total: number | null): string {
  const percent = downloadPercent(done, total);
  if (percent !== null) return `downloading ${percent}%`;
  if (done > 0) return `downloading ${megabytes(done)} MB`;
  return 'downloading';
}

export function stepText(step: InstallStep): string {
  return step.phase === 'downloading' ? progressText(step.done, step.total) : step.phase;
}

export function nextStep(step: InstallStep, event: DownloadEvent): InstallStep {
  if (event.event === 'Started') {
    const total = event.data.contentLength;
    return { phase: 'downloading', done: 0, total: total && total > 0 ? total : null };
  }
  if (event.event === 'Progress') {
    if (step.phase !== 'downloading') return step;
    return { ...step, done: step.done + Math.max(0, event.data.chunkLength) };
  }
  return { phase: 'installing' };
}

export function inTauri(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

async function checkWeb(running: string): Promise<string | null> {
  try {
    const res = await fetch('/version.json', { cache: 'no-store', credentials: 'same-origin' });
    if (!res.ok) return null;
    return newerBuild(running, await res.json());
  } catch {
    return null;
  }
}

async function checkNative(): Promise<NativeUpdate | null> {
  try {
    const { check } = await import('@tauri-apps/plugin-updater');
    const update = await check();
    if (!update) return null;
    return {
      version: update.version,
      async install(onStep) {
        let step = FIRST_STEP;
        onStep(step);
        await update.downloadAndInstall((event) => {
          step = nextStep(step, event);
          onStep(step);
        });
        onStep({ phase: 'restarting' });
        const { relaunch } = await import('@tauri-apps/plugin-process');
        await relaunch();
      }
    };
  } catch {
    return null;
  }
}

export function watchUpdates(running: string, onWeb: (build: string) => void, onNative: (update: NativeUpdate) => void): () => void {
  const web = running !== 'dev';
  const native = inTauri();
  if (!web && !native) return () => {};

  let stopped = false;
  let last = 0;
  let nativeFound = false;

  const run = async () => {
    const now = Date.now();
    if (now - last < MIN_GAP_MS) return;
    last = now;
    if (native && !nativeFound) {
      const update = await checkNative();
      if (update && !stopped) {
        nativeFound = true;
        onNative(update);
      }
    }
    if (web) {
      const build = await checkWeb(running);
      if (build && !stopped) onWeb(build);
    }
  };
  const whenVisible = () => {
    if (document.visibilityState === 'visible') void run();
  };

  void run();
  const timer = setInterval(whenVisible, POLL_MS);
  document.addEventListener('visibilitychange', whenVisible);
  window.addEventListener('focus', whenVisible);
  return () => {
    stopped = true;
    clearInterval(timer);
    document.removeEventListener('visibilitychange', whenVisible);
    window.removeEventListener('focus', whenVisible);
  };
}
