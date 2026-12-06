import { useState } from 'react';

import { Face } from '@/shared-components/Face';
import { cn } from '@/utils/cn';

const BLURRED = 'absolute inset-0 h-full w-full scale-125 object-cover blur-xl';
const BLURRED_STRONG = 'absolute inset-0 h-full w-full scale-[1.2] rounded-none object-cover blur-[40px]';

interface BlurredPictureProps {
  name: string;
  version: number | null;
  src?: string | null;
  className?: string;
  loading?: 'eager' | 'lazy';
  fetchPriority?: 'high' | 'low' | 'auto';
  strong?: boolean;
}

export function BlurredPicture({ name, version, src = null, className, loading, fetchPriority, strong = false }: BlurredPictureProps) {
  const blurred = strong ? BLURRED_STRONG : BLURRED;
  const [broken, setBroken] = useState<string | null>(null);
  const picture = src !== broken ? src : null;
  return (
    <span aria-hidden className={cn('absolute inset-0 overflow-hidden', className)}>
      {picture ? (
        <img
          src={picture}
          alt=""
          draggable={false}
          loading={loading}
          fetchPriority={fetchPriority}
          decoding={loading === 'lazy' ? 'async' : undefined}
          className={blurred}
          onError={() => setBroken(picture)}
        />
      ) : (
        <Face name={name} version={version} className={cn(blurred, 'text-6xl')} />
      )}
      <span className={cn('absolute inset-0', strong ? 'bg-black/50' : 'bg-black/40')} />
    </span>
  );
}
