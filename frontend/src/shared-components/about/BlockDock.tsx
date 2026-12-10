import { RiDeleteBinLine, RiFileCopyLine } from '@remixicon/react';
import { useLayoutEffect, useRef } from 'react';

import { type AboutBlock, blockWord, RETIRED_KINDS } from '@/infra/about-blocks';
import { Tooltip } from '@/shared-components/Tooltip';
import { cn } from '@/utils/cn';

import { TOOL } from './BlockTools';

export function BlockDock({ b, onDuplicate, onRemove }: { b: AboutBlock; onDuplicate: () => void; onRemove: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && !el.matches(':popover-open')) el.showPopover();
  });
  return (
    <div
      ref={ref}
      id="about-block-dock"
      popover="manual"
      role="toolbar"
      aria-label="block"
      className="fixed inset-x-0 bottom-0 top-auto m-0 flex w-full max-w-none items-center gap-1 border-0 border-t border-primaryStroke bg-backgroundSecondary px-2 pb-[max(0.25rem,env(safe-area-inset-bottom))] pt-1 text-textPrimary"
    >
      <span className="min-w-0 flex-1 truncate px-1 text-xs text-textSecondary">{blockWord(b)}</span>
      {!RETIRED_KINDS.has(b.kind) && (
        <Tooltip content="duplicate">
          <button id="about-cell-duplicate" type="button" aria-label="duplicate" onClick={onDuplicate} className={cn(TOOL, 'rounded-control')}>
            <RiFileCopyLine size={14} aria-hidden />
          </button>
        </Tooltip>
      )}
      <Tooltip content="delete">
        <button
          id="about-delete"
          type="button"
          aria-label="delete"
          onClick={onRemove}
          className={cn(TOOL, 'rounded-control text-decrease hover:border-decrease hover:text-decrease')}
        >
          <RiDeleteBinLine size={14} aria-hidden />
        </button>
      </Tooltip>
    </div>
  );
}
