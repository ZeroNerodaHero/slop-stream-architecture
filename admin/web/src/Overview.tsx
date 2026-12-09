import { useEffect, useState } from 'react';

import { ApiError, getOverview, type Overview as Data, type Range } from './api';
import { Chart, type ChartKind, NoHistory } from './Chart';
import { cn } from './cn';
import { Module, ModuleGrid } from './Grid';
import { Button } from './ui';

const RANGE_KEY = 'admin.range';
const RANGES: Range[] = ['24h', '7d', '30d'];

function savedRange(): Range {
  const r = localStorage.getItem(RANGE_KEY);
  return r === '24h' || r === '7d' || r === '30d' ? r : '7d';
}

function per(step: number): string {
  if (step >= 86400) return 'per day';
  if (step === 3600) return 'per hour';
  return `per ${step / 3600}h`;
}

const sum = (v: number[]) => v.reduce((a, b) => a + b, 0);
const last = (v: number[]) => v[v.length - 1] ?? 0;

function RangePick({ value, onPick }: { value: Range; onPick: (r: Range) => void }) {
  return (
    <div role="group" aria-label="range" className="flex gap-1">
      {RANGES.map((r) => (
        <button
          key={r}
          id={`range-${r}`}
          type="button"
          aria-pressed={value === r}
          onClick={() => onPick(r)}
          className={cn(
            'inline-flex h-9 shrink-0 items-center gap-1.5 rounded-control border px-2 text-xs font-semibold transition-[color,background-color,border-color,transform] duration-100 active:scale-[0.97] motion-reduce:active:scale-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primaryBlue md:h-6',
            value === r ? 'border-primaryBlue bg-primaryBlue text-background hover:border-primaryBlueHover hover:bg-primaryBlueHover' : 'border-primaryStroke text-textSecondary hover:border-secondaryStroke hover:text-textPrimary'
          )}
        >
          {r}
        </button>
      ))}
    </div>
  );
}

function Tile({ id, label, value, sub }: { id: string; label: string; value: number | null; sub?: string }) {
  return (
    <Module id={id} colSpan={2} rowSpan={1} phoneSpan={1} className="tile justify-center gap-0.5 px-3 py-2">
      <p className="truncate text-xs font-semibold text-textTertiary">{label}</p>
      <p className="text-2xl font-semibold leading-none tabular-nums text-textPrimary">{value == null ? '–' : value.toLocaleString()}</p>
      {sub && <p className="truncate text-xs text-textSecondary">{sub}</p>}
    </Module>
  );
}

type Graph = {
  id: string;
  heading: string;
  sub: string;
  c: number;
  r: number;
  kind: ChartKind;
  unit: string;
  values: number[] | null;
  headline?: string;
  why?: string;
};

function GraphModule({ g, start, step }: { g: Graph; start: number; step: number }) {
  return (
    <Module id={`m-${g.id}`} colSpan={g.c} rowSpan={g.r} className="gap-2 p-3">
      <header className="flex items-baseline gap-2">
        <h2 className="truncate text-sm font-semibold text-textPrimary">{g.heading}</h2>
        <span className="truncate text-xs text-textTertiary">{g.sub}</span>
        {g.values && g.headline !== undefined && <span className="ml-auto shrink-0 text-sm font-semibold tabular-nums text-primaryBlue">{g.headline}</span>}
      </header>
      {g.values ? <Chart id={`chart-${g.id}`} values={g.values} start={start} step={step} kind={g.kind} unit={g.unit} /> : <NoHistory id={`none-${g.id}`} why={g.why ?? 'not recorded yet'} />}
    </Module>
  );
}

function graphs(d: Data): Graph[] {
  const s = d.series;
  const cu = d.cumulative;
  const p = per(d.step);
  const inRange = (v: number[]) => `+${sum(v).toLocaleString()}`;
  return [
    { id: 'users', heading: 'users', sub: 'total signups', c: 6, r: 3, kind: 'line', unit: 'users', values: cu.signups, headline: last(cu.signups).toLocaleString() },
    { id: 'signups', heading: 'signups', sub: p, c: 4, r: 3, kind: 'bar', unit: 'signups', values: s.signups, headline: inRange(s.signups) },
    { id: 'online', heading: 'users online', sub: 'over time', c: 6, r: 3, kind: 'line', unit: 'online', values: null, why: 'presence is not sampled yet' },
    { id: 'live', heading: 'live streams', sub: 'signed-in streamers', c: 4, r: 3, kind: 'line', unit: 'live', values: s.live, headline: String(Math.max(0, ...s.live)) },
    { id: 'watching', heading: 'watching', sub: 'viewers over time', c: 5, r: 2, kind: 'line', unit: 'watching', values: null, why: 'viewer samples need read access' },
    { id: 'peak-viewers', heading: 'peak viewers', sub: `per stream, ${p}`, c: 5, r: 2, kind: 'bar', unit: 'viewers', values: s.peak_viewers, headline: String(Math.max(0, ...s.peak_viewers)) },
    { id: 'messages-total', heading: 'messages', sub: 'total', c: 4, r: 3, kind: 'line', unit: 'messages', values: null, why: 'chat lines are not kept' },
    {
      id: 'messages',
      heading: 'messages',
      sub: d.messages?.floor ? `${p}, recent only` : p,
      c: 6,
      r: 3,
      kind: 'bar',
      unit: 'messages',
      values: d.messages?.per ?? null,
      headline: d.messages ? inRange(d.messages.per) : undefined,
      why: 'chat is not answering'
    },
    { id: 'dms', heading: 'dms', sub: 'per day', c: 5, r: 2, kind: 'bar', unit: 'dms', values: null, why: 'dm times need read access' },
    { id: 'follows', heading: 'follows', sub: p, c: 5, r: 2, kind: 'bar', unit: 'follows', values: s.follows, headline: inRange(s.follows) },
    { id: 'groups-total', heading: 'groups', sub: 'total', c: 4, r: 2, kind: 'line', unit: 'groups', values: cu.groups, headline: last(cu.groups).toLocaleString() },
    { id: 'groups', heading: 'groups made', sub: p, c: 3, r: 2, kind: 'bar', unit: 'groups', values: s.groups, headline: inRange(s.groups) },
    { id: 'streams', heading: 'streams started', sub: p, c: 3, r: 2, kind: 'bar', unit: 'streams', values: s.streams, headline: inRange(s.streams) },
    { id: 'joins', heading: 'group joins', sub: p, c: 5, r: 2, kind: 'bar', unit: 'joins', values: s.joins, headline: inRange(s.joins) },
    { id: 'members-total', heading: 'memberships', sub: 'total', c: 5, r: 2, kind: 'line', unit: 'memberships', values: cu.joins, headline: last(cu.joins).toLocaleString() },
    { id: 'follows-total', heading: 'follows', sub: 'total', c: 4, r: 2, kind: 'line', unit: 'follows', values: cu.follows, headline: last(cu.follows).toLocaleString() },
    { id: 'channels', heading: 'channels made', sub: p, c: 3, r: 2, kind: 'bar', unit: 'channels', values: s.channels, headline: inRange(s.channels) },
    { id: 'emotes', heading: 'emotes added', sub: p, c: 3, r: 2, kind: 'bar', unit: 'emotes', values: s.emotes, headline: inRange(s.emotes) },
    { id: 'links', heading: 'logins linked', sub: p, c: 4, r: 2, kind: 'bar', unit: 'links', values: s.links, headline: inRange(s.links) },
    { id: 'bans', heading: 'group bans', sub: p, c: 3, r: 2, kind: 'bar', unit: 'bans', values: s.bans, headline: inRange(s.bans) },
    { id: 'stream-bans', heading: 'stream bans', sub: p, c: 3, r: 2, kind: 'bar', unit: 'bans', values: s.stream_bans, headline: inRange(s.stream_bans) },
    { id: 'destinations', heading: 'restreams added', sub: p, c: 5, r: 2, kind: 'bar', unit: 'restreams', values: s.destinations, headline: inRange(s.destinations) },
    { id: 'streams-total', heading: 'streams', sub: 'total', c: 5, r: 2, kind: 'line', unit: 'streams', values: cu.streams, headline: last(cu.streams).toLocaleString() }
  ];
}

export function Overview({ onRefused, hidden }: { onRefused: () => void; hidden?: boolean }) {
  const [range, setRange] = useState<Range>(savedRange);
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tries, setTries] = useState(0);

  useEffect(() => {
    if (hidden) return;
    let live = true;
    setError(null);
    getOverview(range)
      .then((d) => live && setData(d))
      .catch((err: unknown) => {
        if (!live) return;
        if (err instanceof ApiError && err.status === 403) return onRefused();
        setError(err instanceof ApiError ? err.message : 'overview failed');
      });
    return () => {
      live = false;
    };
  }, [range, tries, hidden, onRefused]);

  const pick = (r: Range) => {
    localStorage.setItem(RANGE_KEY, r);
    setRange(r);
  };

  const t = data?.totals;
  const newUsers = data ? sum(data.series.signups) : null;
  const lines = data?.messages ? sum(data.messages.per) : null;

  return (
    <div id="overview" className={cn(hidden ? 'hidden' : 'flex', 'min-w-0 flex-col gap-3')}>
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-base font-semibold">overview</h2>
        <span className="ml-auto" />
        <RangePick value={range} onPick={pick} />
      </div>
      {error && (
        <div className="flex items-center gap-3">
          <p className="text-sm text-decrease">{error}</p>
          <Button onClick={() => setTries((n) => n + 1)}>retry</Button>
        </div>
      )}
      <ModuleGrid id="overview-tiles">
        <Tile id="tile-users" label="users" value={t?.users ?? null} sub={t ? `${t.real_users} real` : undefined} />
        <Tile id="tile-new" label={`new in ${range}`} value={newUsers} />
        <Tile id="tile-active" label="active today" value={t?.active_24h ?? null} sub={t ? `${t.active_7d} this week` : undefined} />
        <Tile id="tile-live" label="live now" value={t?.live_now ?? null} />
        <Tile id="tile-groups" label="groups" value={t?.groups ?? null} sub={t ? `${t.joins} memberships` : undefined} />
        <Tile id="tile-messages" label={`messages in ${range}`} value={lines} sub={data?.messages?.floor ? 'at least' : undefined} />
        <Tile id="tile-dms" label="dms" value={t?.dms ?? null} sub="all time" />
        <Tile id="tile-follows" label="follows" value={t?.follows ?? null} />
        <Tile id="tile-streams" label="streams" value={t?.streams ?? null} sub="all time" />
        <Tile id="tile-emotes" label="emotes" value={t?.emotes ?? null} sub={t ? `${t.channels} channels` : undefined} />
      </ModuleGrid>
      {data ? (
        <ModuleGrid id="overview-graphs">
          {graphs(data).map((g) => (
            <GraphModule key={g.id} g={g} start={data.start} step={data.step} />
          ))}
        </ModuleGrid>
      ) : (
        !error && (
          <p id="overview-loading" className="text-sm text-textSecondary">
            loading
          </p>
        )
      )}
    </div>
  );
}
