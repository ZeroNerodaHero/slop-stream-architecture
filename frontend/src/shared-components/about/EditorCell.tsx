import { RiDeleteBinLine, RiDraggable, RiImageEditLine } from '@remixicon/react';
import { type KeyboardEvent, memo, type MouseEvent, type PointerEvent } from 'react';

import { type AboutBlock, blockWord, hMax } from '@/infra/about-blocks';
import { type UploadState } from '@/infra/upload';
import { DropTarget } from '@/shared-components/FileDrop';
import { Tooltip } from '@/shared-components/Tooltip';
import { UploadProgress } from '@/shared-components/UploadProgress';
import { cn } from '@/utils/cn';

import { cellStyle } from './AboutGrid';
import { BlockTools, TOOL, type Upload } from './BlockTools';
import { BlockView, type PageMeta } from './BlockView';
import { Resize, ResizeCorner, SizePill } from './GridParts';

export type CellHandlers = {
  startMove: (e: PointerEvent<HTMLElement>, id: string, grip: boolean) => void;
  contextMenu: (e: MouseEvent<HTMLDivElement>) => void;
  click: (e: MouseEvent<HTMLDivElement>, b: AboutBlock) => void;
  doubleClick: (e: MouseEvent<HTMLDivElement>, b: AboutBlock) => void;
  picture: (id: string) => void;
  keyDown: (e: KeyboardEvent<HTMLDivElement>, b: AboutBlock, on: boolean) => void;
  gripKey: (e: KeyboardEvent<HTMLButtonElement>, b: AboutBlock) => void;
  gripBlur: (b: AboutBlock) => void;
  patch: (id: string, part: Partial<AboutBlock>) => void;
  copy: (id: string) => void;
  remove: (id: string) => void;
  upload: Upload;
  pitch: () => number;
  sizePreview: (id: string, axis: 'w' | 'h', n: number) => void;
  sizeTo: (id: string, w: number, h: number) => void;
  sizeFits: (id: string, w: number, h: number) => boolean;
  sizeHeld: (id: string, held: boolean) => void;
};

const NO_UPLOADS: Readonly<Record<string, UploadState>> = {};

export const EditorCell = memo(function EditorCell({
  b,
  name,
  meta,
  phone,
  small,
  gridOn,
  cols,
  on,
  ghost,
  keyMove,
  anyMoving,
  tools,
  roomW,
  roomH,
  landed,
  born,
  dropOn,
  busy,
  uploads,
  pill,
  docked,
  h
}: {
  b: AboutBlock;
  name: string;
  meta: PageMeta;
  phone: boolean;
  small: boolean;
  gridOn: boolean;
  cols: number;
  on: boolean;
  ghost: boolean;
  keyMove: boolean;
  anyMoving: boolean;
  tools: boolean;
  roomW: number;
  roomH: number;
  landed: boolean;
  born: boolean;
  dropOn: boolean;
  busy: UploadState | null;
  uploads: Readonly<Record<string, UploadState>> | null;
  pill: boolean | null;
  docked: boolean;
  h: CellHandlers;
}) {
  const picture = b.kind === 'image';
  const stacked = tools && phone;
  const room = roomW > 0 && roomH > 0;
  const onPatch = (part: Partial<AboutBlock>) => h.patch(b.id, part);
  const onHeld = (held: boolean) => h.sizeHeld(b.id, held);
  return (
    <div
      data-block={b.id}
      data-kind={b.kind}
      data-ghost={ghost || keyMove || undefined}
      style={cellStyle(b, !gridOn, cols)}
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
        aria-label={`select ${blockWord(b)}`}
        aria-pressed={on}
        aria-keyshortcuts="e"
        onPointerDown={(e) => h.startMove(e, b.id, false)}
        onContextMenu={h.contextMenu}
        onClick={(e) => h.click(e, b)}
        onDoubleClick={(e) => h.doubleClick(e, b)}
        onKeyDown={(e) => h.keyDown(e, b, on)}
        className={cn(
          'select-none rounded-card outline-offset-2 [-webkit-touch-callout:none] focus-visible:outline focus-visible:outline-1 focus-visible:outline-primaryBlue',
          stacked ? 'min-h-0 flex-1' : 'h-full',
          picture && 'cursor-pointer',
          keyMove
            ? 'outline-dashed outline-1 outline-primaryBlue'
            : on
              ? 'outline outline-2 outline-primaryBlue'
              : 'hover:outline hover:outline-1 hover:outline-secondaryStroke'
        )}
      >
        <div data-fit className={cn('pointer-events-none h-full', gridOn && 'overflow-hidden')}>
          <UploadProgress kind="bucket" state={busy} className="h-full">
            <BlockView b={b} name={name} meta={meta} phone={phone} edit ink={{ id: `about-ink-${b.id}`, on, editable: !small || on, bar: !small, onPatch }} />
          </UploadProgress>
        </div>
      </div>
      <DropTarget id={`about-drop-${b.id}`} shown={dropOn} className="rounded-card" />
      {gridOn && (
        <Tooltip content={anyMoving ? null : 'drag to move'}>
          <button
            id={`about-grip-${b.id}`}
            type="button"
            aria-label={`move ${blockWord(b)}`}
            aria-roledescription="drag handle"
            aria-pressed={keyMove}
            onPointerDown={(e) => h.startMove(e, b.id, true)}
            onKeyDown={(e) => h.gripKey(e, b)}
            onBlur={() => h.gripBlur(b)}
            className={cn(
              TOOL,
              'absolute -left-3.5 top-2 cursor-grab touch-none active:cursor-grabbing max-md:size-7',
              docked && 'scale-[var(--about-unzoom)]',
              on || keyMove ? 'opacity-100' : 'opacity-0 focus-visible:opacity-100 group-hover/block:opacity-100',
              keyMove && 'border-primaryBlue text-primaryBlue'
            )}
          >
            <RiDraggable size={16} aria-hidden />
          </button>
        </Tooltip>
      )}
      {tools && (
        <>
          {!docked && (
            <div
              role="toolbar"
              aria-label="block"
              className={cn('flex flex-wrap justify-end gap-1', stacked ? 'order-first' : 'pointer-events-none absolute inset-x-2 top-2')}
            >
              <BlockTools
                block={b}
                name={name}
                onPatch={onPatch}
                upload={h.upload}
                uploads={uploads ?? NO_UPLOADS}
                onDuplicate={() => h.copy(b.id)}
                size={room ? { w: b.w, h: b.h, maxW: roomW, maxH: roomH } : undefined}
              />
              {picture && (
                <Tooltip content="change image">
                  <button id="about-change-image" type="button" aria-label="change image" onClick={() => h.picture(b.id)} className={cn(TOOL, 'pointer-events-auto')}>
                    <RiImageEditLine size={14} aria-hidden />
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
          {room && (
            <>
              <Resize
                axis="w"
                value={b.w}
                max={roomW}
                pitch={h.pitch}
                onSize={(w) => h.patch(b.id, { w })}
                onPreview={(w) => h.sizePreview(b.id, 'w', w)}
                onHeld={onHeld}
                big={docked}
              />
              <Resize
                axis="h"
                value={b.h}
                max={roomH}
                pitch={h.pitch}
                onSize={(n) => h.patch(b.id, { h: n })}
                onPreview={(n) => h.sizePreview(b.id, 'h', n)}
                onHeld={onHeld}
                big={docked}
              />
              {docked && (
                <ResizeCorner
                  w={b.w}
                  h={b.h}
                  maxW={cols - b.col + 1}
                  maxH={hMax(cols)}
                  pitch={h.pitch}
                  fits={(w, n) => h.sizeFits(b.id, w, n)}
                  onSize={(w, n) => h.patch(b.id, { w, h: n })}
                  onPreview={(w, n) => h.sizeTo(b.id, w, n)}
                  onHeld={onHeld}
                />
              )}
            </>
          )}
        </>
      )}
      {pill !== null && gridOn && <SizePill w={b.w} h={b.h} on={pill} big={docked} />}
    </div>
  );
});
