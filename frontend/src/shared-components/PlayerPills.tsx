import type { HTMLAttributes } from 'react';

import { PresenceSquare } from '@/shared-components/PresenceSquare';
import { cn } from '@/utils/cn';
import { ago } from '@/utils/since';

type OfflinePillProps = Omit<HTMLAttributes<HTMLSpanElement>, 'children'> & { note?: string };

export function OfflinePill({ note, className, ...rest }: OfflinePillProps) {
  return (
    <span
      {...rest}
      className={cn(
        'absolute bottom-2 left-2 flex max-w-[calc(100%-5rem)] items-center gap-1.5 rounded-control border border-white/10 bg-black/70 px-2 py-0.5 text-xs font-semibold text-white',
        className
      )}
    >
      <PresenceSquare status="offline" size="chip" />
      <span className="min-w-0 truncate">
        offline
        {note && (
          <>
            : <span id="offline-note">{note}</span>
          </>
        )}
      </span>
    </span>
  );
}

export function LastLivePill({ id, at, now, className }: { id: string; at: string; now: number; className?: string }) {
  return (
    <span
      id={id}
      className={cn('absolute bottom-2 flex items-center rounded-control border border-white/10 bg-black/70 px-2 py-0.5 text-xs font-semibold text-white', className)}
    >
      last live {ago(at, now)}
    </span>
  );
}
