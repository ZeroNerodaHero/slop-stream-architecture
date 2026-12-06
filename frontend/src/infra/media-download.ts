export type ImageFormat = 'png' | 'jpg' | 'webp';
export type DownloadFormat = ImageFormat | 'original';

export const IMAGE_FORMATS: readonly ImageFormat[] = ['png', 'jpg', 'webp'];
export const DOWNLOAD_FORMATS: readonly DownloadFormat[] = ['png', 'jpg', 'webp', 'original'];
export const LOSSY_QUALITY = 0.92;

const MIME: Record<ImageFormat, string> = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' };

const EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/avif': 'avif',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov'
};

export function mimeOf(format: ImageFormat): string {
  return MIME[format];
}

export function extOf(mime: string | null | undefined, fallback = 'bin'): string {
  const bare = (mime ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  return EXT[bare] ?? fallback;
}

export function qualityOf(format: ImageFormat): number | undefined {
  return format === 'png' ? undefined : LOSSY_QUALITY;
}

export function needsBackdrop(format: ImageFormat): boolean {
  return format === 'jpg';
}

export function baseOf(name: string | null | undefined): string | null {
  const last = (name ?? '').split(/[\\/]/).pop()?.trim() ?? '';
  const bare = last
    .replace(/\.[a-z0-9]{1,5}$/i, '')
    .replace(/[^\w.\- ]+/g, '')
    .replace(/^[.\s]+/, '')
    .trim();
  return bare ? bare.slice(0, 80) : null;
}

export function fileName(name: string | null | undefined, id: string, ext: string): string {
  const base = baseOf(name) ?? `slop-${id.replace(/[^\w-]+/g, '').slice(0, 36) || 'media'}`;
  return `${base}.${ext.replace(/^\./, '').toLowerCase() || 'bin'}`;
}
