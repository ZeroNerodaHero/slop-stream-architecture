import { RiDeleteBinLine, RiFileCopyLine } from '@remixicon/react';

import { type AboutBlock, RETIRED_KINDS } from '@/infra/about-blocks';
import { Tooltip } from '@/shared-components/Tooltip';
import { cn } from '@/utils/cn';

import { cellStyle } from './AboutGrid';

const ACT =
  'flex size-7 items-center justify-center rounded-control transition-[color,transform] duration-100 focus-visible:outline focus-visible:outline-1 focus-visible:outline-primaryBlue active:scale-[0.97] motion-reduce:active:scale-100';

export function BlockActions({ b, onDuplicate, onRemove }: { b: AboutBlock; onDuplicate: () => void; onRemove: () => void }) {
  const below = b.row <= 1;
  return (
    <div style={cellStyle(b)} className="pointer-events-none relative min-w-0">
      <div
        id="about-cell-actions"
        role="toolbar"
        aria-label="block"
        data-below={below || undefined}
        className={cn(
          'pointer-events-auto absolute -right-1 flex rounded-control border border-primaryStroke bg-backgroundSecondary',
          below ? 'top-[calc(100%+10px)]' : 'bottom-[calc(100%+10px)]'
        )}
      >
        {!RETIRED_KINDS.has(b.kind) && (
          <Tooltip content="duplicate" at={below ? 'bottom' : 'top'}>
            <button
              id="about-cell-duplicate"
              type="button"
              aria-label="duplicate"
              onClick={onDuplicate}
              className={cn(ACT, 'text-textSecondary hover:text-textPrimary')}
            >
              <RiFileCopyLine size={16} aria-hidden />
            </button>
          </Tooltip>
        )}
        <Tooltip content="delete" at={below ? 'bottom' : 'top'}>
          <button id="about-delete" type="button" aria-label="delete" onClick={onRemove} className={cn(ACT, 'text-decrease')}>
            <RiDeleteBinLine size={16} aria-hidden />
          </button>
        </Tooltip>
      </div>
    </div>
  );
}
