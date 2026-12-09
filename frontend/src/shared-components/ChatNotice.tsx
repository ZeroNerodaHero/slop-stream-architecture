import { RiCloseLine } from '@remixicon/react';

import { Tooltip } from '@/shared-components/Tooltip';
import { cn } from '@/utils/cn';

const TOAST =
  'pointer-events-auto absolute bottom-full left-1/2 -translate-x-1/2 z-10 mb-2 flex w-max max-w-[calc(100%-1.5rem)] items-center gap-2 rounded-card border border-decrease/60 bg-background px-2 py-1 text-xs text-decrease';

export function ChatNotice({ id, notice, onDismiss }: { id: string; notice: string; onDismiss: () => void }) {
  return (
    <span id={id} role="status" aria-live="polite" className={cn(TOAST, !notice && 'sr-only')}>
      {notice && <span aria-hidden className="pointer-events-none absolute inset-0 bg-decrease/10" />}
      <span className="relative min-w-0 break-words">{notice}</span>
      {notice && (
        <Tooltip content="dismiss">
          <button
            type="button"
            aria-label="dismiss"
            className="relative flex h-4 w-4 shrink-0 items-center justify-center text-decrease hover:text-textPrimary max-md:-my-3 max-md:-mr-2 max-md:h-11 max-md:w-11"
            onClick={onDismiss}
          >
            <RiCloseLine aria-hidden size={12} />
          </button>
        </Tooltip>
      )}
    </span>
  );
}
