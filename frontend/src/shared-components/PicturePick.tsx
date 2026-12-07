import { RiCameraLine } from '@remixicon/react';

import { cn } from '@/utils/cn';

export type PickShape = 'avatar' | 'card' | 'panel';

const ROUND: Record<PickShape, string> = {
  avatar: 'rounded-avatar',
  card: 'rounded-card',
  panel: 'rounded-panel'
};

const CHIP_PAD: Record<PickShape, string> = {
  avatar: '[@media(hover:none)]:p-[max(0.25rem,calc(var(--r-avatar)*0.293))]',
  card: '[@media(hover:none)]:p-1',
  panel: '[@media(hover:none)]:p-1'
};

export function PicturePick({
  id,
  label,
  reveal,
  shape,
  className,
  icon = 28,
  onPick
}: {
  id: string;
  label: string;
  reveal: string;
  shape: PickShape;
  className?: string;
  icon?: number;
  onPick: (file: File) => void;
}) {
  const round = ROUND[shape];
  return (
    <label className={cn('group/pick absolute inset-0 cursor-pointer overflow-hidden', round)}>
      <span
        aria-hidden
        className={cn(
          'absolute flex items-center justify-center overflow-hidden bg-black/50 text-white opacity-0 transition-opacity duration-150 group-has-[:focus-visible]/pick:opacity-100',
          '[@media(hover:none)]:items-end [@media(hover:none)]:justify-end [@media(hover:none)]:bg-transparent [@media(hover:none)]:opacity-100',
          round,
          CHIP_PAD[shape],
          reveal,
          className
        )}
      >
        <span className={cn('flex [@media(hover:none)]:bg-black/60 [@media(hover:none)]:p-1', round)}>
          <RiCameraLine size={icon} />
        </span>
      </span>
      <input
        id={id}
        type="file"
        accept="image/*"
        aria-label={label}
        className="sr-only"
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = '';
          if (file) onPick(file);
        }}
      />
    </label>
  );
}
