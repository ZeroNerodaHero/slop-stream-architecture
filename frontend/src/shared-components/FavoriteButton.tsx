import { RiStarFill, RiStarLine } from '@remixicon/react';
import { type MouseEvent, useState } from 'react';

import { setGroupFavorite } from '@/infra/atoms/groups-atoms';
import { Tooltip } from '@/shared-components/Tooltip';
import { cn } from '@/utils/cn';

export function FavoriteButton({ group, favorite, id, size = 16, className }: { group: string; favorite: boolean; id?: string; size?: number; className?: string }) {
  const [busy, setBusy] = useState(false);
  const label = favorite ? 'unfavorite' : 'favorite';

  async function toggle(e: MouseEvent<HTMLButtonElement>) {
    e.preventDefault();
    e.stopPropagation();
    if (busy) return;
    setBusy(true);
    await setGroupFavorite(group, !favorite);
    setBusy(false);
  }

  return (
    <Tooltip content={label}>
      <button
        type="button"
        id={id}
        aria-label={label}
        aria-pressed={favorite}
        aria-busy={busy}
        onClick={(e) => void toggle(e)}
        className={cn(
          'flex shrink-0 items-center justify-center rounded-control border transition-[color,background-color,border-color,transform] duration-100 active:scale-[0.97] motion-reduce:active:scale-100',
          'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primaryBlue',
          className,
          favorite && 'text-amber-400'
        )}
      >
        {favorite ? <RiStarFill aria-hidden size={size} /> : <RiStarLine aria-hidden size={size} />}
      </button>
    </Tooltip>
  );
}
