import { RiAddLine, RiCloseLine } from '@remixicon/react';
import { useEffect, useRef } from 'react';

import { type AboutBlock, cleanLink, ITEMS_MAX, LABEL_MAX, moved } from '@/infra/about-blocks';
import { Button } from '@/shared-components/Button';
import { INPUT } from '@/shared-components/input';
import { DragHandle, useReorder } from '@/shared-components/Reorderable';
import { Tooltip } from '@/shared-components/Tooltip';
import { cn } from '@/utils/cn';

import { TOOL_BUTTON } from './FormatTools';

type Item = AboutBlock['items'][number];

const FIELD = cn(INPUT, 'h-8 py-1 text-sm max-md:h-11');

export function LinkRows({ id, items, phone, onItems }: { id: string; items: readonly Item[]; phone: boolean; onItems: (items: Item[]) => void }) {
  const fresh = useRef(false);
  const keys = items.map((_, i) => String(i));
  const reorder = useReorder({
    keys,
    keyedByIndex: true,
    name: (k) => items[Number(k)]?.label || `link ${Number(k) + 1}`,
    onMove: (k, to) => onItems(moved(items, Number(k), to))
  });
  useEffect(() => {
    if (!fresh.current) return;
    fresh.current = false;
    document.getElementById(`${id}-${items.length - 1}-label`)?.focus();
  });
  const set = (i: number, part: Partial<Item>) => onItems(items.map((item, j) => (j === i ? { ...item, ...part } : item)));
  return (
    <div id={id} className="pointer-events-auto flex flex-col gap-2.5 pt-9 text-left max-md:pt-[3.25rem]">
      {items.length > 0 && (
        <ul {...reorder.list} className="m-0 flex list-none flex-col gap-2.5 p-0">
          {reorder.order.map((k) => {
            const i = Number(k);
            const item = items[i];
            if (!item) return null;
            const bad = item.href.trim() !== '' && cleanLink(item.href) === null;
            return (
              <li key={k} {...reorder.item(k)} className="flex min-w-0 items-start gap-1">
                {!phone && <DragHandle id={`${id}-${i}-drag`} {...reorder.handle(k)} className="h-8" />}
                <div className="flex min-w-0 flex-1 flex-col gap-1">
                  <input
                    id={`${id}-${i}-label`}
                    aria-label={`link ${i + 1} label`}
                    value={item.label}
                    maxLength={LABEL_MAX}
                    placeholder="label"
                    onChange={(e) => set(i, { label: e.target.value })}
                    className={cn(FIELD, 'font-semibold')}
                  />
                  <input
                    id={`${id}-${i}-href`}
                    aria-label={`link ${i + 1}`}
                    aria-invalid={bad || undefined}
                    value={item.href}
                    maxLength={500}
                    placeholder="link"
                    inputMode="url"
                    onChange={(e) => set(i, { href: e.target.value })}
                    className={cn(FIELD, bad && 'border-decrease focus:border-decrease')}
                  />
                </div>
                <Tooltip content="remove">
                  <button
                    id={`${id}-${i}-remove`}
                    type="button"
                    aria-label={`remove link ${i + 1}`}
                    onClick={() => onItems(items.filter((_, j) => j !== i))}
                    className={cn(TOOL_BUTTON, 'size-7 max-md:size-11')}
                  >
                    <RiCloseLine size={14} aria-hidden />
                  </button>
                </Tooltip>
              </li>
            );
          })}
        </ul>
      )}
      {reorder.status}
      {items.length < ITEMS_MAX && (
        <Button
          id={`${id}-add`}
          size="sm"
          className="gap-1 self-start px-2 py-1 text-xs max-md:min-h-0"
          onClick={() => {
            fresh.current = true;
            onItems([...items, { file: 0, label: '', href: '' }]);
          }}
        >
          <RiAddLine size={14} aria-hidden />
          add link
        </Button>
      )}
    </div>
  );
}
