import { type DownloadFormat, extOf, fileName, type ImageFormat, mimeOf, needsBackdrop, qualityOf } from './media-download.ts';

export function saveBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.rel = 'noopener';
  a.style.display = 'none';
  (document.querySelector('dialog:modal') ?? document.body).appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function fetchBlob(src: string): Promise<Blob> {
  const res = await fetch(src, { credentials: 'same-origin' });
  if (!res.ok) throw new Error('could not download that');
  return res.blob();
}

async function bitmapOf(blob: Blob): Promise<ImageBitmap | HTMLImageElement> {
  if (typeof createImageBitmap === 'function') {
    try {
      return await createImageBitmap(blob);
    } catch {
      return imageOf(blob);
    }
  }
  return imageOf(blob);
}

function imageOf(blob: Blob): Promise<HTMLImageElement> {
  const url = URL.createObjectURL(blob);
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('could not read that picture'));
    };
    img.src = url;
  });
}

export async function convert(blob: Blob, format: ImageFormat): Promise<Blob> {
  const picture = await bitmapOf(blob);
  const width = picture instanceof HTMLImageElement ? picture.naturalWidth : picture.width;
  const height = picture instanceof HTMLImageElement ? picture.naturalHeight : picture.height;
  if (!width || !height) throw new Error('an empty picture');
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('no canvas');
  if (needsBackdrop(format)) {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
  }
  ctx.drawImage(picture, 0, 0);
  if ('close' in picture) picture.close();
  const mime = mimeOf(format);
  const out = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, mime, qualityOf(format)));
  if (!out || out.type !== mime) throw new Error(`${format} is not supported here`);
  return out;
}

export async function downloadMedia(src: string, id: string, format: DownloadFormat, name: string | null = null): Promise<'saved' | 'original'> {
  const blob = await fetchBlob(src);
  const original = () => saveBlob(blob, fileName(name, id, extOf(blob.type, 'bin')));
  if (format === 'original') {
    original();
    return 'saved';
  }
  try {
    saveBlob(await convert(blob, format), fileName(name, id, format));
    return 'saved';
  } catch {
    original();
    return 'original';
  }
}
