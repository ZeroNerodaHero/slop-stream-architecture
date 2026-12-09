import factory from 'libheif-js/libheif-wasm/libheif.js';
import wasmUrl from 'libheif-js/libheif-wasm/libheif.wasm?url';

import type { HeicAsk, HeicReply } from '@/infra/heic-decode';

const scope = self as unknown as { onmessage: ((e: MessageEvent<HeicAsk>) => void) | null; postMessage: (reply: HeicReply, transfer?: Transferable[]) => void };

let lib: Promise<Awaited<ReturnType<typeof factory>>> | null = null;

function libOf() {
  lib ??= fetch(wasmUrl)
    .then((r) => {
      if (!r.ok) throw new Error('no decoder');
      return r.arrayBuffer();
    })
    .then((wasmBinary) => factory({ wasmBinary }));
  lib.catch(() => {
    lib = null;
  });
  return lib;
}

async function decode(bytes: ArrayBuffer): Promise<{ width: number; height: number; data: Uint8ClampedArray<ArrayBuffer> }> {
  const heif = await libOf();
  const images = new heif.HeifDecoder().decode(new Uint8Array(bytes));
  try {
    const image = images[0];
    if (!image) throw new Error('no image');
    const width = image.get_width();
    const height = image.get_height();
    if (width <= 0 || height <= 0) throw new Error('no image');
    const data = new Uint8ClampedArray(width * height * 4);
    await new Promise<void>((resolve, reject) => image.display({ data, width, height }, (shown) => (shown ? resolve() : reject(new Error('no image')))));
    return { width, height, data };
  } finally {
    for (const image of images) image.free();
  }
}

scope.onmessage = (e) => {
  const { id, bytes } = e.data;
  decode(bytes).then(
    (out) => scope.postMessage({ id, ok: true, ...out }, [out.data.buffer]),
    () => scope.postMessage({ id, ok: false })
  );
};
