import { RiArrowDownSLine, RiCloseLine } from '@remixicon/react';
import { useState } from 'react';

import type { MetricGroup } from '@/infra/debug/rings';
import type { Summary } from '@/infra/debug/stats';
import {
  type Axis,
  hotP95,
  loadSections,
  loadSorts,
  nextSort,
  place,
  pool,
  routeParts,
  saveSections,
  saveSorts,
  sectionAxis,
  type SectionSort,
  type SectionState,
  type SortCol,
  sortRows,
  type SortState
} from '@/infra/debug/strip';
import { Tooltip } from '@/shared-components/Tooltip';
import { cn } from '@/utils/cn';

export interface MetricRow {
  key: string;
  label: string;
  summary: Summary;
  recent: readonly number[];
  errors?: number;
}

export interface MetricGroupRows {
  group: MetricGroup;
  rows: readonly MetricRow[];
}

const LABEL_CHARS = 20;
const GRID = 'grid grid-cols-[minmax(6rem,11rem)_minmax(0,1fr)_2.875rem_2.875rem_1.75rem] items-center gap-x-2';
const GRID_API = 'grid grid-cols-[minmax(6rem,11rem)_minmax(0,1fr)_2.875rem_2.875rem_1.75rem_1.75rem] items-center gap-x-2';
const NUM = 'text-right font-mono tabular-nums';
const TIP_FIELDS: [string, keyof Summary][] = [
  ['n', 'n'],
  ['min', 'min'],
  ['p25', 'p25'],
  ['med', 'median'],
  ['mean', 'mean'],
  ['p75', 'p75'],
  ['p95', 'p95'],
  ['max', 'max']
];

const ms = (v: number) => (Number.isFinite(v) ? String(Math.round(v)) : '-');
const Unit = () => <span className="text-textTertiary">ms</span>;
function Ms({ v }: { v: number }) {
  const t = ms(v);
  return t === '-' ? (
    t
  ) : (
    <>
      {t}
      <Unit />
    </>
  );
}
const short = (label: string) => (label.length > LABEL_CHARS ? `…${label.slice(-(LABEL_CHARS - 1))}` : label);

function storage(): Storage | null {
  try {
    return localStorage;
  } catch {
    return null;
  }
}

export function Legend() {
  return (
    <div className="flex items-center gap-3 font-mono text-[10px] font-normal text-textTertiary">
      <span className="flex items-center gap-1">
        <span aria-hidden className="h-1.5 w-3 bg-primaryBlue" />
        p25–p75
      </span>
      <span className="flex items-center gap-1">
        <span aria-hidden className="h-2.5 w-0.5 bg-white" />
        med
      </span>
      <span className="flex items-center gap-1">
        <span aria-hidden className="h-2.5 w-0.5 bg-caution" />
        p95
      </span>
      <span className="flex items-center gap-1">
        <span aria-hidden className="h-1.5 w-3 bg-secondaryStroke" />
        min–max
      </span>
    </div>
  );
}

function Strip({ s, axis }: { s: Summary; axis: Axis }) {
  const min = place(s.min, axis);
  const p25 = place(s.p25, axis);
  return (
    <div className="relative h-1.5 bg-backgroundTertiary">
      <span className="absolute inset-y-0 bg-secondaryStroke" style={{ left: `${min}%`, width: `${place(s.max, axis) - min}%` }} />
      <span className="absolute inset-y-0 min-w-px bg-primaryBlue" style={{ left: `${p25}%`, width: `${place(s.p75, axis) - p25}%` }} />
      <span className="absolute -inset-y-0.5 w-0.5 -translate-x-1/2 bg-white" style={{ left: `${place(s.median, axis)}%` }} />
      <span className="absolute -inset-y-0.5 w-0.5 -translate-x-1/2 bg-caution" style={{ left: `${place(s.p95, axis)}%` }} />
    </div>
  );
}

function Label({ group, row }: { group: MetricGroup; row: MetricRow }) {
  if (group !== 'api') return <span className="truncate text-textSecondary">{short(row.label)}</span>;
  const { method, badge, path } = routeParts(row.key);
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <span
        className={cn(
          'flex h-3 w-3 shrink-0 items-center justify-center rounded-control border font-mono text-[8px] leading-none',
          method === 'GET' ? 'border-secondaryStroke text-textTertiary' : 'border-primaryBlue text-primaryBlue'
        )}
      >
        {badge}
      </span>
      <span className="truncate text-textSecondary">{short(path)}</span>
    </span>
  );
}

function Row({ group, row, axis, onDrop }: { group: MetricGroup; row: MetricRow; axis: Axis; onDrop: (key: string) => void }) {
  const s = row.summary;
  const tip = (
    <span className="flex gap-2 font-mono font-normal tabular-nums">
      {TIP_FIELDS.map(([word, field]) => (
        <span key={word}>
          <span className="text-textTertiary">{word}</span> {field === 'n' ? s.n : <Ms v={s[field]} />}
        </span>
      ))}
    </span>
  );
  const word = `reset ${group === 'api' ? routeParts(row.key).path : row.label}`;
  return (
    <div data-metric={row.key} className="flex h-4 items-center gap-1 hover:bg-backgroundTertiary">
      <Tooltip content={tip}>
        <div className={cn(group === 'api' ? GRID_API : GRID, 'h-4 min-w-0 flex-1')}>
          <Label group={group} row={row} />
          <Strip s={s} axis={axis} />
          <span className={cn(NUM, 'text-textPrimary')}>
            <Ms v={s.median} />
          </span>
          <span className={cn(NUM, hotP95(s) ? 'text-caution' : 'text-textSecondary')}>
            <Ms v={s.p95} />
          </span>
          {group === 'api' && <span className={cn(NUM, row.errors ? 'text-decrease' : 'text-textTertiary')}>{row.errors ?? 0}</span>}
          <span className={cn(NUM, 'text-textSecondary')}>{s.n}</span>
        </div>
      </Tooltip>
      <Tooltip content={word}>
        <button
          type="button"
          aria-label={word}
          data-drop={row.key}
          onClick={() => onDrop(row.key)}
          className="relative flex h-4 w-4 shrink-0 items-center justify-center rounded-control text-textTertiary outline-none before:absolute before:-inset-1 hover:text-primaryBlue focus-visible:text-primaryBlue"
        >
          <RiCloseLine aria-hidden size={12} />
        </button>
      </Tooltip>
    </div>
  );
}

const SORT_WORD: Record<SortCol, string> = { med: 'median', p95: 'p95', err: 'errors', n: 'count' };

function SortButton({ group, col, sort, onSort }: { group: MetricGroup; col: SortCol; sort: SectionSort; onSort: (col: SortCol) => void }) {
  const active = sort.col === col;
  const next = active && sort.dir === 'desc' ? 'low to high' : 'high to low';
  return (
    <Tooltip content={`sort ${group} by ${SORT_WORD[col]}, ${next}`}>
      <button
        id={`timings-sort-${group}-${col}`}
        type="button"
        aria-label={`sort by ${SORT_WORD[col]}`}
        aria-pressed={active}
        onClick={() => onSort(col)}
        className={cn(
          'flex h-4 items-center justify-end gap-px justify-self-end whitespace-nowrap outline-none hover:text-textPrimary focus-visible:text-primaryBlue focus-visible:underline',
          active ? 'text-textSecondary' : 'text-textTertiary'
        )}
      >
        {active && <span className="text-[10px] text-textTertiary">{sort.dir === 'desc' ? '↓' : '↑'}</span>}
        {col}
      </button>
    </Tooltip>
  );
}

function Ticks({ group, axis, sort, onSort }: { group: MetricGroup; axis: Axis; sort: SectionSort; onSort: (col: SortCol) => void }) {
  const last = axis.ticks.length - 1;
  return (
    <div className="flex h-4 items-center gap-1">
      <div className={cn(group === 'api' ? GRID_API : GRID, 'h-4 min-w-0 flex-1 font-mono text-[10px] text-textTertiary')}>
        <span />
        <div className="relative h-full">
          {axis.ticks.map((v, i) => (
            <span key={v} className={cn('absolute top-0', i === 0 ? '' : i === last ? '-translate-x-full' : '-translate-x-1/2')} style={{ left: `${place(v, axis)}%` }}>
              {v}
              <Unit />
            </span>
          ))}
        </div>
        <SortButton group={group} col="med" sort={sort} onSort={onSort} />
        <SortButton group={group} col="p95" sort={sort} onSort={onSort} />
        {group === 'api' && <SortButton group={group} col="err" sort={sort} onSort={onSort} />}
        <SortButton group={group} col="n" sort={sort} onSort={onSort} />
      </div>
      <span aria-hidden className="w-4 shrink-0" />
    </div>
  );
}

function Section({
  g,
  open,
  onToggle,
  sort,
  onSort,
  onDrop
}: {
  g: MetricGroupRows;
  open: boolean;
  onToggle: () => void;
  sort: SectionSort;
  onSort: (col: SortCol) => void;
  onDrop: (key: string) => void;
}) {
  const p = pool(g.rows);
  const word = `${open ? 'collapse' : 'expand'} ${g.group}`;
  const axis = sectionAxis(
    g.rows.map((r) => r.summary),
    2
  );
  return (
    <section data-group={g.group} className="border-b border-primaryStroke last:border-b-0">
      <div className="flex h-[26px] cursor-pointer select-none items-center gap-2" onClick={onToggle}>
        <Tooltip content={word}>
          <button
            id={`timings-toggle-${g.group}`}
            type="button"
            aria-label={word}
            aria-expanded={open}
            onClick={(e) => {
              e.stopPropagation();
              onToggle();
            }}
            className={cn(
              'flex h-5 w-5 shrink-0 items-center justify-center rounded-control border bg-backgroundSecondary hover:border-primaryBlue hover:text-primaryBlue',
              open ? 'border-primaryBlue text-primaryBlue' : 'border-primaryStroke text-textSecondary'
            )}
          >
            <RiArrowDownSLine aria-hidden size={14} className={open ? undefined : '-rotate-90'} />
          </button>
        </Tooltip>
        <span className="font-semibold text-textPrimary">{g.group}</span>
        <span className="text-textTertiary">{g.rows.length}</span>
        <span className="ml-auto flex shrink-0 gap-3 font-mono tabular-nums text-textTertiary">
          <span>
            med{' '}
            <span className="font-semibold text-textPrimary">
              <Ms v={p.median} />
            </span>
          </span>
          <span>
            p95{' '}
            <span className="text-textSecondary">
              <Ms v={p.p95} />
            </span>
          </span>
          {g.group === 'api' && (
            <span>
              err <span className={p.errors ? 'text-decrease' : 'text-textSecondary'}>{p.errors}</span>
            </span>
          )}
          <span>
            n <span className="text-textSecondary">{p.n}</span>
          </span>
        </span>
      </div>
      {open && (
        <div className="pb-2">
          <Ticks group={g.group} axis={axis} sort={sort} onSort={onSort} />
          {sortRows(g.rows, sort).map((r) => (
            <Row key={r.key} group={g.group} row={r} axis={axis} onDrop={onDrop} />
          ))}
        </div>
      )}
    </section>
  );
}

export function TimingsView({ groups, onDrop }: { groups: readonly MetricGroupRows[]; onDrop: (key: string) => void }) {
  const [sections, setSections] = useState<SectionState>(() => loadSections(storage()));
  const toggle = (group: MetricGroup) => {
    const next = { ...sections, [group]: !sections[group] };
    setSections(next);
    saveSections(storage(), next);
  };
  const [sorts, setSorts] = useState<SortState>(() => loadSorts(storage()));
  const resort = (group: MetricGroup, col: SortCol) => {
    const next = { ...sorts, [group]: nextSort(sorts[group], col) };
    setSorts(next);
    saveSorts(storage(), next);
  };
  const shown = groups.filter((g) => g.rows.length > 0);
  return (
    <div id="profiler-timings" className="min-h-0 flex-1 overflow-y-auto px-3 pb-1 text-xs leading-4">
      {shown.length === 0 && <p className="py-2 text-textTertiary">nothing yet. a chat, a say, a watch or an api call shows up here when it finishes.</p>}
      {shown.map((g) => (
        <Section
          key={g.group}
          g={g}
          open={sections[g.group]}
          onToggle={() => toggle(g.group)}
          sort={sorts[g.group]}
          onSort={(col) => resort(g.group, col)}
          onDrop={onDrop}
        />
      ))}
    </div>
  );
}
