import { RiCloseLine, RiSettings3Line } from '@remixicon/react';
import { type KeyboardEvent, type MouseEvent, type PointerEvent, useId, useLayoutEffect, useRef, useState } from 'react';

import { GRID_PRESET_NAMES, GRID_PRESETS, type GridPreset, PHONE_PRESETS, phonePresetOf, presetOf } from '@/infra/about-blocks';
import { Button } from '@/shared-components/Button';
import { SHEET_DIALOG, SheetGrab, useSheetBack } from '@/shared-components/MobileSheet';
import { Segmented } from '@/shared-components/Segmented';
import { Tooltip } from '@/shared-components/Tooltip';
import { cn } from '@/utils/cn';

import { TOOL } from './BlockTools';

type View = 'desktop' | 'phone';

const VIEWS = [
  { value: 'desktop', label: 'desktop' },
  { value: 'phone', label: 'phone' }
] as const;

const PREVIEW_ROWS: Record<GridPreset, number> = { small: 3, normal: 5, large: 9 };
const PHONE_ROWS: Record<GridPreset, number> = { small: 3, normal: 4, large: 5 };
const PHONE_W = 34;
const CELL = 10;
const GAP = 3;

const KEYS: Record<string, (i: number, n: number) => number> = {
  ArrowLeft: (i, n) => (i - 1 + n) % n,
  ArrowUp: (i, n) => (i - 1 + n) % n,
  ArrowRight: (i, n) => (i + 1) % n,
  ArrowDown: (i, n) => (i + 1) % n,
  Home: () => 0,
  End: (_, n) => n - 1
};

interface SettingsProps {
  cols: number;
  pcols: number;
  phone: boolean;
  onDensity: (p: GridPreset) => void;
  onPhoneDensity: (p: GridPreset) => void;
  onView: (v: View) => void;
}

export function AboutSettings({ tool, ...props }: SettingsProps & { tool?: string }) {
  const [open, setOpen] = useState(false);
  const gear = useRef<HTMLButtonElement | null>(null);
  return (
    <>
      <Tooltip content={open ? null : 'settings'}>
        <button
          ref={gear}
          id="about-settings"
          type="button"
          aria-label="settings"
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={() => setOpen(true)}
          className={cn(tool ?? TOOL, 'active:scale-[0.97] motion-reduce:active:scale-100', open && 'border-primaryBlue text-primaryBlue')}
        >
          <RiSettings3Line size={14} aria-hidden />
        </button>
      </Tooltip>
      {open && (
        <SettingsDialog
          {...props}
          onClosed={() => {
            setOpen(false);
            gear.current?.focus();
          }}
        />
      )}
    </>
  );
}

function SettingsDialog({ cols, pcols, phone, onDensity, onPhoneDensity, onView, onClosed }: SettingsProps & { onClosed: () => void }) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const pressedBackdrop = useRef(false);
  const cards = useRef<(HTMLButtonElement | null)[]>([]);
  const current = phone ? phonePresetOf(pcols) : presetOf(cols);
  const pick = phone ? onPhoneDensity : onDensity;
  const index = current ? GRID_PRESET_NAMES.indexOf(current) : -1;

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || dialog.open) return;
    dialog.showModal();
    return () => {
      if (dialog.open) dialog.close();
    };
  }, []);

  const close = () => dialogRef.current?.close();
  useSheetBack(close);
  const onPointerDown = (e: PointerEvent<HTMLDialogElement>) => {
    pressedBackdrop.current = e.target === e.currentTarget;
  };
  const onClick = (e: MouseEvent<HTMLDialogElement>) => {
    if (pressedBackdrop.current && e.target === e.currentTarget) close();
  };
  const onCardKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const move = KEYS[e.key];
    if (!move) return;
    e.preventDefault();
    const next = move(index < 0 ? (e.key === 'ArrowRight' || e.key === 'ArrowDown' ? -1 : 0) : index, GRID_PRESET_NAMES.length);
    const p = GRID_PRESET_NAMES[next];
    if (!p) return;
    pick(p);
    cards.current[next]?.focus();
  };

  return (
    <dialog
      ref={dialogRef}
      id="about-settings-dialog"
      data-sheet=""
      aria-labelledby="about-settings-title"
      onPointerDown={onPointerDown}
      onClick={onClick}
      onClose={(event) => {
        event.stopPropagation();
        onClosed();
      }}
      className={cn(
        'm-auto w-[min(420px,calc(100vw-3rem))] md:rounded-panel border border-primaryStroke bg-backgroundSecondary p-5 text-base text-textPrimary backdrop:bg-black/30',
        SHEET_DIALOG
      )}
    >
      <SheetGrab onDismiss={close} />
      <h2 id="about-settings-title" className="border-l-4 border-primaryBlue pl-3 text-xl font-semibold leading-tight">
        settings
      </h2>
      <Tooltip at="left" content="close">
        <button id="about-settings-close" type="button" aria-label="close" onClick={close} className={cn(TOOL, 'absolute right-3.5 top-3.5')}>
          <RiCloseLine size={14} aria-hidden />
        </button>
      </Tooltip>
      <h3 className="mt-4 mb-2 text-xs font-semibold text-textSecondary">grid size</h3>
      <div
        id="about-density"
        role="radiogroup"
        aria-label={phone ? 'phone grid size' : 'grid size'}
        data-view={phone ? 'phone' : 'desktop'}
        onKeyDown={onCardKey}
        className="grid grid-cols-3 gap-2"
      >
        {GRID_PRESET_NAMES.map((p, i) => {
          const on = i === index;
          return (
            <button
              key={p}
              ref={(el) => {
                cards.current[i] = el;
              }}
              id={`about-density-${p}`}
              type="button"
              role="radio"
              aria-checked={on}
              tabIndex={on || (index < 0 && i === 0) ? 0 : -1}
              onClick={() => pick(p)}
              className={cn(
                'flex flex-col items-center gap-2 rounded-card border bg-background px-2.5 pb-2 pt-2.5 transition-colors focus-visible:border-primaryBlue focus-visible:outline-none active:scale-[0.97] motion-reduce:active:scale-100',
                on ? 'border-primaryBlue' : 'border-primaryStroke hover:border-secondaryStroke'
              )}
            >
              {phone ? <PhonePreview cols={PHONE_PRESETS[p]} rows={PHONE_ROWS[p]} on={on} /> : <Preview cols={GRID_PRESETS[p]} rows={PREVIEW_ROWS[p]} on={on} />}
              <span className={cn('text-xs font-semibold', on ? 'text-primaryBlue' : 'text-textPrimary')}>{p}</span>
            </button>
          );
        })}
      </div>
      <h3 className="mt-4 mb-2 text-xs font-semibold text-textSecondary">view</h3>
      <Segmented
        id="about-view"
        label="preview size"
        value={phone ? 'phone' : 'desktop'}
        options={VIEWS}
        onChange={onView}
        className="[&_[aria-checked=true]]:text-primaryBlue"
      />
      <div className="mt-5 flex justify-end">
        <Button id="about-settings-done" size="sm" variant="primary" onClick={close}>
          done
        </Button>
      </div>
    </dialog>
  );
}

function Preview({ cols, rows, on }: { cols: number; rows: number; on: boolean }) {
  const id = `about-settings-tiles-${useId().replace(/[^\w-]/g, '')}`;
  const pitch = CELL + GAP;
  const w = cols * pitch - GAP;
  const h = rows * pitch - GAP;
  const fill = on ? 'fill-primaryBlue/55' : 'fill-textTertiary/45';
  return (
    <svg aria-hidden viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="xMidYMid meet" className="h-11 w-full">
      <defs>
        <pattern id={id} patternUnits="userSpaceOnUse" width={pitch} height={pitch}>
          <rect width={CELL} height={CELL} className={cn(fill, 'soft:hidden bubble:hidden')} />
          <rect width={CELL} height={CELL} rx={0.22 * CELL} className={cn(fill, 'hidden soft:inline')} />
          <circle cx={CELL / 2} cy={CELL / 2} r={CELL * 0.42} className={cn(fill, 'hidden bubble:inline')} />
        </pattern>
      </defs>
      <rect width={w} height={h} fill={`url(#${id})`} />
    </svg>
  );
}

function PhonePreview({ cols, rows, on }: { cols: number; rows: number; on: boolean }) {
  const w = (PHONE_W - (cols - 1) * GAP) / cols;
  const h = CELL;
  const total = rows * h + (rows - 1) * GAP;
  const fill = on ? 'fill-primaryBlue/55' : 'fill-textTertiary/45';
  const cells = Array.from({ length: rows * cols }, (_, i) => ({ x: (i % cols) * (w + GAP), y: Math.floor(i / cols) * (h + GAP) }));
  return (
    <svg aria-hidden viewBox={`0 0 ${PHONE_W} ${total}`} preserveAspectRatio="xMidYMid meet" className="h-11 w-full">
      {cells.map(({ x, y }) => (
        <g key={`${x}:${y}`}>
          <rect x={x} y={y} width={w} height={h} className={cn(fill, 'soft:hidden bubble:hidden')} />
          <rect x={x} y={y} width={w} height={h} rx={0.22 * Math.min(w, h)} className={cn(fill, 'hidden soft:inline')} />
          <rect x={x} y={y} width={w} height={h} rx={Math.min(w, h) / 2} className={cn(fill, 'hidden bubble:inline')} />
        </g>
      ))}
    </svg>
  );
}
