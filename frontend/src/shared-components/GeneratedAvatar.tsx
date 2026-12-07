import { useEffect, useRef } from 'react';
import { cn } from '@/utils/cn';
import { AVATAR_SIZE } from './avatar-data';
import { faceHash, faceKey, paintFace } from '@/infra/generated-face';

export function colorOf(name: string, lightness = 0.55): string {
  return `oklch(${lightness} 0.14 ${faceHash(name) % 360})`;
}

interface GeneratedAvatarProps {
  name: string;
  className?: string;
}

export function GeneratedAvatar({ name, className }: GeneratedAvatarProps) {
  const key = faceKey(name);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !key) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    paintFace(ctx, key);
  }, [key]);

  if (!key) {
    return (
      <span
        aria-hidden
        className={cn(
          'flex h-10 w-10 shrink-0 select-none items-center justify-center rounded-avatar border border-primaryStroke bg-backgroundTertiary text-lg font-semibold uppercase leading-none text-textTertiary',
          className
        )}
      >
        ?
      </span>
    );
  }

  return (
    <canvas
      ref={canvasRef}
      width={AVATAR_SIZE}
      height={AVATAR_SIZE}
      aria-hidden
      className={cn('h-10 w-10 shrink-0 select-none rounded-avatar border border-primaryStroke', className)}
      style={{ imageRendering: 'pixelated' }}
    />
  );
}
