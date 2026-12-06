export const WIDE = 16 / 9;

export function isTall(ratio: number | null | undefined): boolean {
  return typeof ratio === 'number' && Number.isFinite(ratio) && ratio > 0 && ratio <= 1;
}

export function ratioOf(width: number, height: number): number | null {
  return Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0 ? width / height : null;
}

export function bytesFromRange(header: string | null | undefined): number | null {
  const m = header ? /\/(\d+)\s*$/.exec(header) : null;
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

export function sizeWords(bytes: number | null | undefined): string | null {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return null;
  if (bytes < 1024) return `${Math.round(bytes)} b`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} kb`;
  const mb = bytes / (1024 * 1024);
  return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} mb`;
}

export function secondsOk(seconds: number | null | undefined): seconds is number {
  return typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0;
}
