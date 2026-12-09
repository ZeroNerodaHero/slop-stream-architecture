import { type PointerEvent, useLayoutEffect, useRef, useState } from 'react';

import { cn } from './cn';

export type ChartKind = 'line' | 'bar';

const PAD = { left: 34, right: 8, top: 8, bottom: 20 };
const X_LABEL_PX = 96;

function niceMax(v: number): number {
  if (v <= 4) return 4;
  const mag = 10 ** Math.floor(Math.log10(v));
  const n = v / mag;
  const step = n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10;
  return step * mag;
}

function compact(v: number): string {
  if (Math.abs(v) >= 1_000_000) return `${+(v / 1_000_000).toFixed(1)}m`;
  if (Math.abs(v) >= 1000) return `${+(v / 1000).toFixed(1)}k`;
  return Number.isInteger(v) ? String(v) : String(+v.toFixed(1));
}

export function whenLabel(ms: number, step: number, long = false): string {
  const d = new Date(ms);
  if (step >= 86400) return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  const hour = d.toLocaleTimeString(undefined, { hour: 'numeric' }).replace(/\s/g, '').toLowerCase();
  if (!long && step < 6 * 3600) return hour;
  return `${d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} ${hour}`;
}

function useSize() {
  const ref = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const read = () => setSize({ w: el.clientWidth, h: el.clientHeight });
    read();
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return { ref, ...size };
}

export function Chart({ id, values, start, step, kind, unit }: { id?: string; values: number[]; start: number; step: number; kind: ChartKind; unit: string }) {
  const { ref, w, h } = useSize();
  const [hover, setHover] = useState<number | null>(null);
  const n = values.length;
  const max = niceMax(Math.max(0, ...values));
  const iw = Math.max(0, w - PAD.left - PAD.right);
  const ih = Math.max(0, h - PAD.top - PAD.bottom);
  const slot = n ? iw / n : 0;
  const x = (i: number) => PAD.left + slot * i + slot / 2;
  const y = (v: number) => PAD.top + ih - (v / max) * ih;
  const at = (i: number) => (start + i * step) * 1000;

  const line = values.map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join('');
  const area = n ? `${line}L${x(n - 1).toFixed(1)},${y(0)}L${x(0).toFixed(1)},${y(0)}Z` : '';
  const ticks = [0, max / 2, max];
  const every = Math.max(1, Math.ceil(n / Math.max(2, Math.min(4, Math.floor(iw / X_LABEL_PX)))));
  const xLabels = values.map((_, i) => i).filter((i) => (n - 1 - i) % every === 0);

  const move = (e: PointerEvent<SVGSVGElement>) => {
    if (!n || !slot) return;
    const box = e.currentTarget.getBoundingClientRect();
    const i = Math.floor((e.clientX - box.left - PAD.left) / slot);
    setHover(Math.min(n - 1, Math.max(0, i)));
  };

  const tipLeft = hover == null ? 0 : Math.min(Math.max(x(hover), 60), Math.max(60, w - 60));

  return (
    <div id={id} ref={ref} className="chart relative min-h-0 flex-1 text-primaryBlue">
      {w > 0 && h > 0 && (
        <svg width={w} height={h} role="img" aria-label={`${unit} over time`} onPointerMove={move} onPointerLeave={() => setHover(null)} className="block touch-none select-none">
          {ticks.map((t) => (
            <g key={t}>
              <line x1={PAD.left} x2={w - PAD.right} y1={y(t)} y2={y(t)} className="stroke-primaryStroke" strokeWidth={1} shapeRendering="crispEdges" />
              <text x={PAD.left - 6} y={y(t)} dy="0.32em" textAnchor="end" className="fill-textTertiary font-code text-[10px]">
                {compact(t)}
              </text>
            </g>
          ))}
          {xLabels.map((i) => (
            <text key={i} x={x(i)} y={h - 5} textAnchor={x(i) + 36 > w ? 'end' : x(i) - 36 < PAD.left - 10 ? 'start' : 'middle'} className="fill-textTertiary font-code text-[10px]">
              {whenLabel(at(i), step)}
            </text>
          ))}
          {kind === 'bar' ? (
            values.map((v, i) => {
              const bw = Math.max(1, slot * 0.7);
              return <rect key={i} x={x(i) - bw / 2} y={y(v)} width={bw} height={Math.max(0, y(0) - y(v))} className={cn('fill-current', hover != null && hover !== i && 'opacity-50')} />;
            })
          ) : (
            <>
              <path d={area} className="fill-current opacity-15" />
              <path d={line} fill="none" className="stroke-current" strokeWidth={2} strokeLinejoin="round" />
            </>
          )}
          {hover != null && (
            <>
              <line x1={x(hover)} x2={x(hover)} y1={PAD.top} y2={y(0)} className="stroke-secondaryStroke" strokeWidth={1} shapeRendering="crispEdges" />
              {kind === 'line' && <rect x={x(hover) - 3.5} y={y(values[hover]) - 3.5} width={7} height={7} className="fill-current" />}
            </>
          )}
        </svg>
      )}
      {hover != null && (
        <div
          role="status"
          className="pointer-events-none absolute top-0 flex -translate-x-1/2 items-baseline gap-2 whitespace-nowrap rounded-card border border-primaryStroke bg-background px-2 py-1 text-xs"
          style={{ left: tipLeft }}
        >
          <span className="text-textSecondary">{whenLabel(at(hover), step, true)}</span>
          <span className="font-semibold tabular-nums text-textPrimary">
            {values[hover].toLocaleString()} {unit}
          </span>
        </div>
      )}
    </div>
  );
}

export function NoHistory({ id, why }: { id?: string; why: string }) {
  return (
    <div id={id} className="no-history relative flex min-h-0 flex-1 flex-col items-center justify-center gap-1 border border-dashed border-primaryStroke text-center">
      <p className="text-sm font-semibold text-textSecondary">no history yet</p>
      <p className="text-xs text-textTertiary">{why}</p>
    </div>
  );
}
