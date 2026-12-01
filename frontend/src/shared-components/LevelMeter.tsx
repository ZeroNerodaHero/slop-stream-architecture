import { useEffect, useRef, useState } from 'react';

import { Tooltip } from '@/shared-components/Tooltip';
import { cn } from '@/utils/cn';

export const SEGMENTS = 16;
const AMBER_FROM = 11;

function segmentTone(i: number): string {
  if (i === SEGMENTS - 1) return 'data-[lit]:bg-decrease';
  if (i >= AMBER_FROM) return 'data-[lit]:bg-caution';
  return 'data-[lit]:bg-increase';
}

interface LevelMeterProps {
  id: string;
  label: string;
  read: (now: number) => number;
  clipping?: (now: number) => boolean;
  clipId?: string;
  clipTip?: string;
  mark?: number;
  markId?: string;
  className?: string;
}

export function LevelMeter({ id, label, read, clipping, clipId, clipTip, mark, markId, className }: LevelMeterProps) {
  const root = useRef<HTMLSpanElement | null>(null);
  const reader = useRef(read);
  const clipper = useRef(clipping);
  const [hot, setHot] = useState(false);
  const clip = clipping !== undefined;
  useEffect(() => {
    reader.current = read;
    clipper.current = clipping;
  }, [read, clipping]);
  useEffect(() => {
    const el = root.current;
    if (!el) return;
    const segments = Array.from(el.querySelectorAll<HTMLElement>('[data-segment]'));
    const win = el.ownerDocument.defaultView ?? window;
    let frame = 0;
    let shown = -1;
    let lit = -1;
    let was = false;
    if (clip) el.dataset.clipping = 'false';
    const paint = (now: number) => {
      const level = reader.current(now);
      const pct = Math.round(level * 100);
      if (pct !== shown) {
        shown = pct;
        el.setAttribute('aria-valuenow', String(pct));
      }
      const count = Math.round(level * SEGMENTS);
      const clipped = clipper.current?.(now) === true;
      if (count !== lit || clipped !== was) {
        lit = count;
        segments.forEach((seg, i) => {
          const on = i < count || (clipped && i === SEGMENTS - 1);
          if (on) seg.dataset.lit = '';
          else delete seg.dataset.lit;
        });
      }
      if (clipped !== was) {
        was = clipped;
        el.dataset.clipping = clipped ? 'true' : 'false';
        setHot(clipped);
      }
      frame = win.requestAnimationFrame(paint);
    };
    frame = win.requestAnimationFrame(paint);
    return () => win.cancelAnimationFrame(frame);
  }, [clip]);
  const marked = mark !== undefined && mark > 0;
  const meter = (
    <span
      ref={root}
      id={id}
      role="meter"
      aria-label={`${label} level`}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={0}
      className={cn('relative flex h-2 min-w-0 flex-1 items-stretch gap-0.5', className)}
    >
      {Array.from({ length: SEGMENTS }, (_, i) => (
        <span key={i} data-segment id={i === SEGMENTS - 1 ? clipId : undefined} className={cn('block min-w-0 flex-1 bg-backgroundTertiary', segmentTone(i))} />
      ))}
      {marked && <span id={markId} aria-hidden className="absolute -inset-y-0.5 w-0.5 bg-textPrimary" style={{ left: `calc((100% - 2px) * ${Math.min(1, mark)})` }} />}
    </span>
  );
  if (!clip) return meter;
  return <Tooltip content={hot ? (clipTip ?? null) : null}>{meter}</Tooltip>;
}
