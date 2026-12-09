export interface HeicAsk {
  id: number;
  bytes: ArrayBuffer;
}

export type HeicReply = { id: number; ok: true; width: number; height: number; data: Uint8ClampedArray<ArrayBuffer> } | { id: number; ok: false };

export interface HeicPixels {
  width: number;
  height: number;
  data: Uint8ClampedArray<ArrayBuffer>;
}

const IDLE_MS = 30_000;

let worker: Worker | null = null;
let idle: ReturnType<typeof setTimeout> | null = null;
let count = 0;
const waiting = new Map<number, { resolve: (pixels: HeicPixels) => void; reject: (err: Error) => void }>();

function stop() {
  worker?.terminate();
  worker = null;
  for (const wait of waiting.values()) wait.reject(new Error('heic decoder stopped'));
  waiting.clear();
}

function workerOf(): Worker {
  if (idle !== null) clearTimeout(idle);
  idle = null;
  if (worker) return worker;
  const w = new Worker(new URL('./heic.worker.ts', import.meta.url), { type: 'module', name: 'heic' });
  w.onmessage = (e: MessageEvent<HeicReply>) => {
    const reply = e.data;
    const wait = waiting.get(reply.id);
    waiting.delete(reply.id);
    if (wait) {
      if (reply.ok) wait.resolve({ width: reply.width, height: reply.height, data: reply.data });
      else wait.reject(new Error('heic decode failed'));
    }
    if (waiting.size === 0) idle = setTimeout(stop, IDLE_MS);
  };
  w.onerror = () => stop();
  worker = w;
  return w;
}

export async function decodeHeic(file: Blob): Promise<HeicPixels> {
  const bytes = await file.arrayBuffer();
  const id = ++count;
  return new Promise((resolve, reject) => {
    waiting.set(id, { resolve, reject });
    workerOf().postMessage({ id, bytes } satisfies HeicAsk, [bytes]);
  });
}
