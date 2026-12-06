export type Frame = 'tall' | 'square' | 'wide';

export const SQUARE_SLACK = 0.1;

export function ratioOf(width: number | null | undefined, height: number | null | undefined): number | null {
  return typeof width === 'number' && typeof height === 'number' && Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0 ? width / height : null;
}

export function frameOf(ratio: number | null | undefined): Frame {
  if (typeof ratio !== 'number' || !Number.isFinite(ratio) || ratio <= 0) return 'wide';
  if (ratio < 1 - SQUARE_SLACK) return 'tall';
  if (ratio <= 1 + SQUARE_SLACK) return 'square';
  return 'wide';
}

export const FRAME_CLASS: Record<Frame, string> = {
  tall: 'w-[220px] aspect-[9/16]',
  square: 'w-[240px] aspect-square',
  wide: 'w-[360px] aspect-video'
};

export function secondsOk(seconds: number | null | undefined): seconds is number {
  return typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0;
}
