import { RiDeleteBinLine, RiFileCopyLine } from '@remixicon/react';
import { type KeyboardEvent, memo, type MouseEvent, type PointerEvent } from 'react';

import { type AboutBlock, blockWord, hMax, type Rect, RETIRED_KINDS, rowsMax } from '@/infra/about-blocks';
import { type UploadState } from '@/infra/upload';
import { DropTarget } from '@/shared-components/FileDrop';
import { Tooltip } from '@/shared-components/Tooltip';
import { UploadProgress } from '@/shared-components/UploadProgress';
import { cn } from '@/utils/cn';

import { cellStyle } from './AboutGrid';
import { TOOL } from './BlockTools';
import { BlockView, type PageMeta } from './BlockView';
import { EDGES, Resizer, SizePill } from './GridParts';

export type CellHandlers = {
  startMove: (e: PointerEvent<HTMLElement>, id: string) => void;
  contextMenu: (e: MouseEvent<HTMLDivElement>) => void;
  click: (e: MouseEvent<HTMLDivElement>, b: AboutBlock) => void;
  keyDown: (e: KeyboardEvent<HTMLDivElement>, b: AboutBlock, on: boolean) => void;
  gripBlur: (b: AboutBlock) => void;
  patch: (id: string, part: Partial<AboutBlock>) => void;
  remove: (id: string) => void;
  duplicate: (id: string) => void;
  pitch: () => number;
  sizeTo: (id: string, r: Rect) => void;
  sizeFits: (id: string, r: Rect) => boolean;
  sizeHeld: (id: string, held: boolean) => void;
};

const NO_PATCH = () => undefined;

export const EditorCell = memo(function EditorCell({
  b,
  name,
  meta,
  phone,
  gridOn,
  cols,
  pcols,
  on,
  ghost,
  keyMove,
  tools,
  roomW,
  roomH,
  landed,
  born,
  dropOn,
  busy,
  pill,
  docked,
  h
}: {
  b: AboutBlock;
  name: string;
  meta: PageMeta;
  phone: boolean;
  gridOn: boolean;
  cols: number;
  pcols: number;
  on: boolean;
  ghost: boolean;
  keyMove: boolean;
  tools: boolean;
  roomW: number;
  roomH: number;
  landed: boolean;
  born: boolean;
  dropOn: boolean;
  busy: UploadState | null;
  pill: boolean | null;
  docked: boolean;
  h: CellHandlers;
}) {
  const stacked = tools && phone;
  const room = roomW > 0 && roomH > 0;
  const onHeld = (held: boolean) => h.sizeHeld(b.id, held);
  return (
    <div
      data-block={b.id}
      data-kind={b.kind}
      data-ghost={ghost || keyMove || undefined}
      style={cellStyle(b, !gridOn, cols, pcols)}
      className={cn(
        'group/block relative min-w-0',
        ghost && 'pointer-events-none opacity-0',
        keyMove && 'opacity-40',
        stacked && 'flex flex-col gap-1',
        landed && 'motion-safe:animate-[about-land_160ms_ease-out]',
        born && 'motion-safe:animate-[about-new_200ms_ease-out]'
      )}
    >
      <div
        role="button"
        tabIndex={0}
        aria-label={`edit ${blockWord(b)}`}
        aria-haspopup="dialog"
        aria-pressed={on}
        aria-keyshortcuts={gridOn ? 'e m Alt+ArrowUp Alt+ArrowDown Alt+ArrowLeft Alt+ArrowRight Alt+Shift+ArrowRight Alt+Shift+ArrowDown' : 'e'}
        onPointerDown={(e) => h.startMove(e, b.id)}
        onContextMenu={h.contextMenu}
        onClick={(e) => h.click(e, b)}
        onKeyDown={(e) => h.keyDown(e, b, on)}
        onBlur={() => h.gripBlur(b)}
        className={cn(
          'select-none rounded-card outline-offset-2 [-webkit-touch-callout:none] focus-visible:outline focus-visible:outline-1 focus-visible:outline-primaryBlue',
          stacked ? 'min-h-0 flex-1' : 'h-full',
          gridOn ? 'cursor-grab active:cursor-grabbing' : 'cursor-pointer',
          keyMove
            ? 'outline-dashed outline-1 outline-primaryBlue'
            : on
              ? 'outline outline-2 outline-primaryBlue'
              : 'hover:outline hover:outline-1 hover:outline-secondaryStroke'
        )}
      >
        <div data-fit className={cn('pointer-events-none h-full', gridOn && 'overflow-hidden')}>
          <UploadProgress kind="bucket" state={busy} className="h-full">
            <BlockView b={b} name={name} meta={meta} phone={phone} edit ink={{ id: `about-ink-${b.id}`, on: false, editable: false, bar: false, onPatch: NO_PATCH }} />
          </UploadProgress>
        </div>
      </div>
      <DropTarget id={`about-drop-${b.id}`} shown={dropOn} className="rounded-card" />
      {tools && (
        <>
          {!docked && (
            <div
              role="toolbar"
              aria-label="block"
              className={cn('flex flex-wrap justify-end gap-1', stacked ? 'order-first' : 'pointer-events-none absolute left-2 right-5 top-4')}
            >
              {!RETIRED_KINDS.has(b.kind) && (
                <Tooltip content="duplicate">
                  <button
                    id="about-cell-duplicate"
                    type="button"
                    aria-label="duplicate"
                    onClick={() => h.duplicate(b.id)}
                    className={cn(TOOL, 'pointer-events-auto rounded-control')}
                  >
                    <RiFileCopyLine size={14} aria-hidden />
                  </button>
                </Tooltip>
              )}
              <Tooltip content="delete">
                <button
                  id="about-delete"
                  type="button"
                  aria-label="delete"
                  onClick={() => h.remove(b.id)}
                  className={cn(TOOL, 'pointer-events-auto rounded-control text-decrease hover:border-decrease hover:text-decrease')}
                >
                  <RiDeleteBinLine size={14} aria-hidden />
                </button>
              </Tooltip>
            </div>
          )}
          {room &&
            EDGES.map((edge) => (
              <Resizer
                key={edge}
                edge={edge}
                rect={b}
                cols={cols}
                maxH={hMax(cols)}
                rows={rowsMax(cols)}
                pitch={h.pitch}
                fits={(r) => h.sizeFits(b.id, r)}
                onSize={(r) => h.patch(b.id, { col: r.col, row: r.row, w: r.w, h: r.h })}
                onPreview={(r) => h.sizeTo(b.id, r)}
                onHeld={onHeld}
                big={docked}
              />
            ))}
        </>
      )}
      {pill !== null && gridOn && <SizePill w={b.w} h={b.h} on={pill} big={docked} />}
    </div>
  );
});
