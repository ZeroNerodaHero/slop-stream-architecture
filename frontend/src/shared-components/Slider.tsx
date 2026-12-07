import { type KeyboardEvent, type PointerEvent, type ReactNode, useRef, useState } from 'react';

import { CONTROL_HEIGHT } from '@/shared-components/input';
import { cn } from '@/utils/cn';

export type SliderTone = 'page' | 'player' | 'thin';

interface SliderProps {
  id?: string;
  label?: string;
  ariaLabel: string;
  value: number;
  min?: number;
  max?: number;
  step?: number;
  format: (value: number) => string;
  valueText?: string;
  valueId?: string;
  describedBy?: string;
  disabled?: boolean;
  tone?: SliderTone;
  className?: string;
  children?: ReactNode;
  onChange: (value: number) => void;
  onKeyDown?: (e: KeyboardEvent<HTMLDivElement>) => void;
  onStart?: () => void;
  onEnd?: () => void;
}

const decimalsOf = (step: number) => {
  const text = String(step);
  const dot = text.indexOf('.');
  return dot === -1 ? 0 : text.length - dot - 1;
};

export function Slider({
  id,
  label,
  ariaLabel,
  value,
  min = 0,
  max = 1,
  step = 0.01,
  format,
  valueText,
  valueId,
  describedBy,
  disabled = false,
  tone = 'page',
  className,
  children,
  onChange,
  onKeyDown,
  onStart,
  onEnd
}: SliderProps) {
  const [dragging, setDragging] = useState(false);
  const held = useRef(false);
  const pointer = useRef<number | null>(null);
  const span = max - min;
  const shown = Math.min(max, Math.max(min, value));
  const ratio = span > 0 ? (shown - min) / span : 0;
  const percent = ratio * 100;
  const text = format(shown);

  const snap = (raw: number) => {
    const bounded = Math.min(max, Math.max(min, raw));
    const stepped = step > 0 ? min + Math.round((bounded - min) / step) * step : bounded;
    return Math.min(max, Math.max(min, Number(stepped.toFixed(decimalsOf(step)))));
  };

  const send = (raw: number) => {
    const next = snap(raw);
    if (next !== value) onChange(next);
  };

  const fromPointer = (e: PointerEvent<HTMLDivElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    if (box.width <= 0) return;
    send(min + Math.min(1, Math.max(0, (e.clientX - box.left) / box.width)) * span);
  };

  const press = (e: PointerEvent<HTMLDivElement>) => {
    if (disabled || e.button !== 0 || held.current) return;
    e.preventDefault();
    e.currentTarget.focus({ preventScroll: true });
    e.currentTarget.setPointerCapture(e.pointerId);
    held.current = true;
    pointer.current = e.pointerId;
    setDragging(true);
    onStart?.();
    fromPointer(e);
  };

  const release = (e: PointerEvent<HTMLDivElement>) => {
    if (!held.current || e.pointerId !== pointer.current) return;
    held.current = false;
    pointer.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    setDragging(false);
    onEnd?.();
  };

  const KEYS: Record<string, () => number> = {
    ArrowRight: () => shown + step,
    ArrowUp: () => shown + step,
    ArrowLeft: () => shown - step,
    ArrowDown: () => shown - step,
    PageUp: () => shown + span / 10,
    PageDown: () => shown - span / 10,
    Home: () => min,
    End: () => max
  };

  const key = (e: KeyboardEvent<HTMLDivElement>) => {
    if (disabled) return;
    onKeyDown?.(e);
    if (e.defaultPrevented) return;
    const move = KEYS[e.key];
    if (!move) return;
    e.preventDefault();
    if (!e.repeat) onStart?.();
    send(move());
  };

  const keyUp = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!disabled && KEYS[e.key]) onEnd?.();
  };

  const player = tone === 'player';
  const thin = tone === 'thin';
  const edge = ratio > 0 && ratio < 1;

  return (
    <div
      id={id}
      role="slider"
      tabIndex={disabled ? undefined : 0}
      aria-label={ariaLabel}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={shown}
      aria-valuetext={valueText ?? text}
      aria-describedby={describedBy}
      aria-disabled={disabled || undefined}
      aria-orientation="horizontal"
      data-dragging={dragging || undefined}
      onPointerDown={press}
      onPointerMove={(e) => held.current && e.pointerId === pointer.current && fromPointer(e)}
      onPointerUp={release}
      onPointerCancel={release}
      onLostPointerCapture={release}
      onKeyDown={key}
      onKeyUp={keyUp}
      className={cn(
        'group/slider relative flex min-w-0 touch-none select-none items-center font-sans outline-none',
        player
          ? 'h-8'
          : thin
            ? 'h-3'
            : cn(
                CONTROL_HEIGHT,
                'overflow-hidden rounded-control border border-primaryStroke bg-backgroundTertiary text-xs tabular-nums transition-colors duration-150 focus-visible:border-primaryBlue'
              ),
        !player && !thin && !disabled && 'hover:border-primaryBlue/50 data-[dragging]:border-primaryBlue/50 focus-visible:hover:border-primaryBlue',
        disabled ? 'cursor-not-allowed opacity-50' : 'cursor-pointer',
        className
      )}
    >
      {player ? (
        <span aria-hidden className="relative flex h-3 w-full items-center">
          <span className="relative block h-1.5 w-full overflow-hidden rounded-control bg-white/30 outline-1 outline-offset-2 outline-primaryBlue group-focus-visible/slider:outline">
            <span className="absolute inset-y-0 left-0 bg-white" style={{ width: `${percent}%` }} />
          </span>
          {edge && <span className="absolute inset-y-0 w-0.5 bg-white" style={{ left: `calc((100% - 2px) * ${ratio})` }} />}
        </span>
      ) : thin ? (
        <span
          aria-hidden
          className={cn(
            'relative block h-2 w-full overflow-hidden rounded-control border border-primaryStroke bg-backgroundTertiary transition-colors duration-150 group-focus-visible/slider:border-primaryBlue',
            !disabled && 'group-hover/slider:border-primaryBlue/50 group-data-[dragging]/slider:border-primaryBlue/50'
          )}
        >
          <span className="absolute inset-y-0 left-0 bg-primaryBlue/40 group-data-[dragging]/slider:bg-primaryBlue/55" style={{ width: `${percent}%` }} />
          {edge && <span className="absolute inset-y-0 w-0.5 bg-primaryBlue" style={{ left: `calc((100% - 2px) * ${ratio})` }} />}
        </span>
      ) : (
        <>
          <span aria-hidden className="absolute inset-y-0 left-0 bg-primaryBlue/20 group-data-[dragging]/slider:bg-primaryBlue/30" style={{ width: `${percent}%` }} />
          {edge && <span aria-hidden className="absolute inset-y-0 w-0.5 bg-primaryBlue" style={{ left: `calc((100% - 2px) * ${ratio})` }} />}
          {label && <span className="relative min-w-0 truncate pl-2 text-textSecondary">{label}</span>}
          <span
            id={valueId}
            className="relative ml-auto mr-1 shrink-0 whitespace-nowrap rounded-control bg-backgroundTertiary px-1 leading-4 text-textPrimary group-data-[dragging]/slider:font-semibold"
          >
            {text}
          </span>
        </>
      )}
      {children}
    </div>
  );
}
