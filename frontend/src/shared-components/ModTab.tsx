import { type RemixiconComponentType, RiAddLine, RiForbidLine, RiIndeterminateCircleLine, RiShieldUserLine, RiSubtractLine, RiTimerLine } from '@remixicon/react';
import { type UseQueryResult, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { Fragment, type KeyboardEvent, type ReactNode, useEffect, useRef, useState } from 'react';

import { type Janny, type ModLogRow, type SearchHit, type StreamBans, api, messageOf } from '@/infra/api';
import type { ChatMode } from '@/infra/atoms/chat-atoms';
import { PRESENCE_WORD } from '@/infra/atoms/presence-atoms';
import { loadMyProfile } from '@/infra/atoms/profile-atoms';
import { usePeopleSearch } from '@/infra/people-search';
import { Button } from '@/shared-components/Button';
import { ConfirmDialog } from '@/shared-components/ConfirmDialog';
import { Face } from '@/shared-components/Face';
import { NoticeDialog } from '@/shared-components/NoticeDialog';
import { Who } from '@/shared-components/PersonRow';
import { PresenceSquare } from '@/shared-components/PresenceSquare';
import { SearchInput } from '@/shared-components/SearchInput';
import { Segmented, type SegmentedOption } from '@/shared-components/Segmented';
import { Tooltip } from '@/shared-components/Tooltip';
import { WelcomeEditor } from '@/shared-components/WelcomeEditor';
import { Info } from '@/shared-components/user-modal/parts';
import { cn } from '@/utils/cn';
import { roveTabs, TAB, TAB_OFF, TAB_ON } from '@/utils/tabs';

function ago(iso: string): string {
  const secs = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  if (secs < 60) return 'just now';
  if (secs < 3600) return `${Math.floor(secs / 60)}m ago`;
  if (secs < 86400) return `${Math.floor(secs / 3600)}h ago`;
  return `${Math.floor(secs / 86400)}d ago`;
}

function countdown(secs: number): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  if (secs < 3600) return `${Math.floor(secs / 60)}:${pad(secs % 60)}`;
  return `${Math.floor(secs / 3600)}h ${pad(Math.floor((secs % 3600) / 60))}m`;
}

function secsLeft(iso: string, now: number): number {
  return Math.ceil((new Date(iso).getTime() - now) / 1000);
}

function leftWords(secs: number): string {
  if (secs < 60) return `${secs}s left`;
  const mins = Math.ceil(secs / 60);
  if (mins < 60) return `${mins}m left`;
  if (mins < 1440) return `${Math.floor(mins / 60)}h${mins % 60 ? ` ${mins % 60}m` : ''} left`;
  const hours = Math.floor((mins % 1440) / 60);
  return `${Math.floor(mins / 1440)}d${hours ? ` ${hours}h` : ''} left`;
}

function useNow(ticking: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!ticking) return;
    const tick = () => setNow(Date.now());
    const first = window.setTimeout(tick, 0);
    const id = window.setInterval(tick, 1000);
    return () => {
      window.clearTimeout(first);
      window.clearInterval(id);
    };
  }, [ticking]);
  return now;
}

function length(secs: number): string {
  if (secs < 60) return `${secs}s`;
  if (secs < 3600) return `${Math.round(secs / 60)}m`;
  if (secs < 86400) return `${Math.round(secs / 3600)}h`;
  return `${Math.round(secs / 86400)}d`;
}

function detailOf(row: ModLogRow): string {
  switch (row.action) {
    case 'delete': {
      const text = row.snapshot?.text?.trim();
      if (text) return text;
      const pics = row.snapshot?.images?.length ?? 0;
      return pics ? `${pics} picture${pics > 1 ? 's' : ''}` : '';
    }
    case 'ban':
      return row.snapshot?.reason ?? '';
    case 'timeout':
      return row.snapshot?.seconds ? length(row.snapshot.seconds) : '';
    default:
      return '';
  }
}

function chipColor(action: string): string {
  if (action === 'ban' || action === 'ip ban') return 'border-decrease/60 text-decrease';
  if (action === 'timeout') return 'border-caution/60 text-caution';
  return 'border-primaryStroke text-textTertiary';
}

const CATEGORIES = [
  { word: 'deletes', actions: ['delete'] },
  { word: 'bans', actions: ['ban', 'unban'] },
  { word: 'timeouts', actions: ['timeout', 'untimeout'] },
  { word: 'jannies', actions: ['janny', 'unjanny'] }
] as const;
const COVERED: ReadonlySet<string> = new Set(CATEGORIES.flatMap((c) => c.actions));
const FILTERS = ['all', 'active', ...CATEGORIES.map((c) => c.word), 'other'] as const;
type Filter = (typeof FILTERS)[number];

function shows(filter: Filter, action: string): boolean {
  if (filter === 'other') return !COVERED.has(action);
  const category = CATEGORIES.find((c) => c.word === filter);
  return !category || (category.actions as readonly string[]).includes(action);
}

function useFaces(names: string[]): Map<string, number | null> {
  const reads = useQueries({
    queries: names.map((n) => ({
      queryKey: ['face', n],
      queryFn: () => api.streamer(n).then((s) => s.avatar),
      staleTime: 5 * 60_000,
      retry: false
    }))
  });
  return new Map(names.map((n, i) => [n, reads[i]?.data ?? null]));
}

function JannySearch({ skip, busy, onPick }: { skip: Set<string>; busy: boolean; onPick: (who: string) => Promise<unknown> }) {
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const box = useRef<HTMLInputElement | null>(null);
  const found = usePeopleSearch(query);
  const hits = found.hits.filter((h) => !skip.has(h.name));
  const shown = open && found.q !== '';
  const at = Math.min(active, Math.max(0, hits.length - 1));

  useEffect(() => {
    if (shown) document.getElementById(`mod-janny-hit-${at}`)?.scrollIntoView({ block: 'nearest' });
  }, [shown, at]);

  const pick = (hit: SearchHit) => {
    if (busy) return;
    setQuery('');
    setActive(0);
    box.current?.focus();
    void onPick(hit.name);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape' && shown) {
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      return;
    }
    if (!shown || hits.length === 0) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const step = e.key === 'ArrowDown' ? 1 : -1;
      setActive((at + step + hits.length) % hits.length);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const hit = hits[at];
      if (hit) pick(hit);
    }
  };

  return (
    <div className="relative min-w-0">
      <SearchInput
        ref={box}
        id="mod-janny-search"
        label="find someone to make a janny"
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={shown}
        aria-controls="mod-janny-hits"
        aria-activedescendant={shown && hits.length > 0 ? `mod-janny-hit-${at}` : undefined}
        value={query}
        onChange={(e) => {
          setQuery(e.target.value);
          setActive(0);
          setOpen(true);
        }}
        onClear={() => {
          setQuery('');
          setActive(0);
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onKeyDown={onKeyDown}
        maxLength={32}
        autoComplete="off"
        autoCapitalize="off"
        spellCheck={false}
      />
      {shown && (
        <ul
          id="mod-janny-hits"
          role="listbox"
          aria-label="people found"
          onMouseDown={(e) => e.preventDefault()}
          className="absolute left-0 right-0 top-full z-20 mt-1 max-h-72 overflow-y-auto rounded-panel border border-primaryStroke bg-backgroundSecondary py-1 soft:px-1 bubble:px-1"
        >
          {hits.length === 0 ? (
            <li className="px-3 py-1.5 text-sm text-textTertiary">{found.settled ? 'nobody found' : 'searching'}</li>
          ) : (
            hits.map((hit, i) => (
              <li
                key={hit.name}
                id={`mod-janny-hit-${i}`}
                role="option"
                aria-selected={i === at}
                data-name={hit.name}
                onMouseMove={() => i !== at && setActive(i)}
                onClick={() => pick(hit)}
                className={cn('flex cursor-pointer items-center gap-2 rounded-control px-2 py-1', i === at ? 'bg-primaryBlue/10' : 'hover:bg-backgroundTertiary')}
              >
                <span className="relative block shrink-0">
                  <Face name={hit.name} version={hit.avatar} className="h-8 w-8 text-sm max-md:h-10 max-md:w-10 max-md:text-lg" />
                  <PresenceSquare status={hit.presence} className="border-backgroundSecondary" />
                </span>
                <span className="sr-only">{PRESENCE_WORD[hit.presence]}</span>
                <Who name={hit.name} verified={hit.verified} oauthVerified={hit.oauth_verified} className={cn('text-sm', i === at && 'text-primaryBlue')} />
              </li>
            ))
          )}
        </ul>
      )}
    </div>
  );
}

const LIST_TIPS: Record<'jannies' | 'banned' | 'timeouts', string | null> = {
  jannies: null,
  banned: null,
  timeouts: null
};
type List = keyof typeof LIST_TIPS;
const LIST_ICONS: Record<List, RemixiconComponentType> = { jannies: RiShieldUserLine, banned: RiForbidLine, timeouts: RiTimerLine };
const LIST_WORDS: Record<List, string> = { jannies: 'jannies', banned: 'banned', timeouts: 'timed out' };
const STEP_SECS = 15 * 60;

interface HeldRow {
  lift: 'ban' | 'timeout';
  kind: string;
  name: string;
  guest?: string;
  by: string | null;
  at?: string;
  reason: string;
  left: number | null;
}

function heldRows(bans: StreamBans | undefined, now: number): HeldRow[] {
  if (!bans) return [];
  const banned: HeldRow[] = bans.bans.map((b) => ({
    lift: 'ban',
    kind: b.kind ?? 'ban',
    name: b.name,
    guest: b.guest,
    by: b.by,
    at: b.at,
    reason: b.reason,
    left: b.ends ? Math.max(0, secsLeft(b.ends, now)) : null
  }));
  return banned.sort((a, b) => new Date(b.at ?? 0).getTime() - new Date(a.at ?? 0).getTime());
}

interface TimedRow {
  name: string;
  guest?: string;
  by: string | null;
  at?: string;
  reason: string;
  left: number;
}

function timedRows(bans: StreamBans | undefined, now: number): TimedRow[] {
  if (!bans) return [];
  return bans.timeouts
    .map((t): TimedRow => ({ name: t.name, guest: t.guest, by: t.by, at: t.at, reason: t.reason ?? '', left: secsLeft(t.until, now) }))
    .filter((t) => t.left > 0)
    .sort((a, b) => a.left - b.left);
}

function liftOf(name: string, row: HeldRow): Promise<unknown> {
  if (row.lift === 'ban') return row.guest ? api.unbanGuestFromChat(name, row.guest) : api.unbanFromChat(name, row.name);
  return row.guest ? api.liftGuestChatTimeout(name, row.guest) : api.liftChatTimeout(name, row.name);
}

function clearOf(name: string, row: TimedRow): Promise<unknown> {
  return row.guest ? api.liftGuestChatTimeout(name, row.guest) : api.liftChatTimeout(name, row.name);
}

const STEP_BUTTON = 'w-8 shrink-0 px-0 max-md:min-w-11';

const COUNT = 'text-sm tabular-nums text-textTertiary';

const PICKED = 'border-primaryBlue bg-primaryBlue/10 text-primaryBlue';

function FilterChip({ word, picked, onPick, className, children }: { word: string; picked: boolean; onPick: () => void; className?: string; children?: ReactNode }) {
  return (
    <Button size="sm" data-filter={word} aria-pressed={picked} onClick={onPick} className={cn('shrink-0', picked && PICKED, className)}>
      {children ?? word}
    </Button>
  );
}

function Empty({ id, children }: { id: string; children: ReactNode }) {
  return (
    <p
      id={id}
      className="flex items-center justify-center gap-2 rounded-control border border-dashed border-primaryStroke px-3 py-6 bubble:rounded-card text-sm text-textSecondary"
    >
      <RiIndeterminateCircleLine aria-hidden size={16} className="shrink-0 text-textTertiary" />
      {children}
    </p>
  );
}

function Card({ id, title, tip, count, children }: { id?: string; title: string; tip?: string; count?: number; children: ReactNode }) {
  return (
    <section
      id={id}
      className="flex h-full min-w-0 flex-col gap-3 rounded-panel border border-primaryStroke bg-backgroundSecondary p-3 bubble:border-transparent md:p-4 md:bubble:bg-background"
    >
      <div className="flex items-center gap-1.5">
        <h3 className="text-xs font-semibold uppercase tracking-wide text-textSecondary">{title}</h3>
        {tip && <Info tip={tip} />}
        {count !== undefined && <span className={cn('ml-auto', COUNT)}>{count}</span>}
      </div>
      {children}
    </section>
  );
}

const ROW = 'flex items-center gap-2 border-b border-primaryStroke bubble:border-transparent px-3 py-1.5 last:border-b-0 max-md:min-h-[52px] max-md:py-2';
const ROW_FACE = 'h-6 w-6 shrink-0 text-[10px]';
const ROW_TEXT = 'flex min-w-0 flex-1 items-center gap-2 max-md:flex-col max-md:items-stretch max-md:gap-0';
const ROW_NAME = 'min-w-0 truncate text-sm font-semibold';
const ROW_WHAT = 'min-w-0 flex-1 truncate text-sm text-textSecondary max-md:text-[13px]';
const GUEST = 'shrink-0 text-xs text-textTertiary';

function ListedName({ name, guest, className }: { name: string; guest?: string; className?: string }) {
  if (!guest) return <span className={cn(ROW_NAME, className)}>{name}</span>;
  return (
    <span className={cn('flex min-w-0 items-baseline gap-1.5', className)}>
      <span className={ROW_NAME}>{name}</span>
      <span className={GUEST}>guest</span>
    </span>
  );
}

const INSET = 'md:bubble:bg-backgroundSecondary';
const ROWS = cn('rounded-control border border-primaryStroke bg-background bubble:rounded-card bubble:border-transparent', INSET);

const MODE_OPTIONS: readonly SegmentedOption<ChatMode>[] = [
  { value: 'everyone', label: 'everyone' },
  { value: 'accounts', label: 'accounts only' },
  { value: 'followers', label: 'followers only' },
  { value: 'followers_1h', label: 'followers 1h+' }
];

function ChatModeSection({ name, busy, run }: { name: string; busy: boolean; run: Run }) {
  const mode = useQuery({ queryKey: ['chat-mode', name], queryFn: () => api.chatMode(name), retry: false });
  const [picked, setPicked] = useState<ChatMode | null>(null);
  const value = picked ?? mode.data?.mode ?? 'everyone';
  const pick = (next: ChatMode) => {
    if (busy || next === value) return;
    setPicked(next);
    void run(() => api.setChatMode(name, next)).then(() => setPicked(null));
  };
  return (
    <Card id="mod-chat-mode" title="chat mode">
      {mode.isError ? (
        <p className="text-sm text-decrease">{messageOf(mode.error)}</p>
      ) : (
        <Segmented
          id="mod-chat-mode-pick"
          label="who may talk"
          options={MODE_OPTIONS}
          value={value}
          onChange={pick}
          className="self-start max-md:h-auto max-md:w-full max-md:leading-tight max-md:[&>button]:py-1"
        />
      )}
    </Card>
  );
}

function WelcomeSection() {
  useEffect(() => {
    void loadMyProfile();
  }, []);

  return (
    <Card id="mod-welcome-card" title="welcome message">
      <div className="min-w-0">
        <WelcomeEditor id="mod-welcome" previewClassName={INSET} />
      </div>
    </Card>
  );
}

function standing(rows: ModLogRow[], banned: Set<string>, timedOut: Set<string>, jannies: Set<string>): Set<ModLogRow> {
  const newest = new Map<string, ModLogRow>();
  for (const row of rows) {
    const who = row.guest ?? row.target;
    const still = (row.action === 'ban' && banned.has(who)) || (row.action === 'timeout' && timedOut.has(who)) || (row.action === 'janny' && jannies.has(row.target));
    if (!still) continue;
    const key = `${row.action}:${who}`;
    const had = newest.get(key);
    if (!had || new Date(row.at).getTime() > new Date(had.at).getTime()) newest.set(key, row);
  }
  return new Set(newest.values());
}

function When({ at }: { at: string }) {
  return (
    <Tooltip content={new Date(at).toLocaleString()}>
      <span tabIndex={0} className="outline-none focus-visible:text-primaryBlue">
        {ago(at)}
      </span>
    </Tooltip>
  );
}

function Chip({ action }: { action: string }) {
  return <span className={cn('inline-block shrink-0 rounded-control border px-1.5 text-xs leading-5', chipColor(action))}>{action}</span>;
}

function Detail({ text }: { text: string }) {
  if (!text) return <span>—</span>;
  return (
    <Tooltip content={text}>
      <span tabIndex={0} className="block truncate outline-none focus-visible:text-primaryBlue">
        {text}
      </span>
    </Tooltip>
  );
}

type Run = (what: () => Promise<unknown>) => Promise<void>;

function ListsCard({
  name,
  jannies,
  bans,
  faces,
  busy,
  run
}: {
  name: string;
  jannies: UseQueryResult<Janny[]>;
  bans: UseQueryResult<StreamBans>;
  faces: Map<string, number | null>;
  busy: boolean;
  run: Run;
}) {
  const [list, setList] = useState<List>('jannies');
  const [asking, setAsking] = useState<HeldRow | null>(null);
  const now = useNow((bans.data?.timeouts.length ?? 0) > 0 || (bans.data?.bans ?? []).some((b) => b.ends));
  const skip = new Set([name, ...(jannies.data ?? []).map((j) => j.name)]);
  const held = heldRows(bans.data, now);
  const timed = timedRows(bans.data, now);
  const [find, setFind] = useState('');
  const needle = find.trim().toLowerCase();
  const found = needle ? timed.filter((t) => t.name.toLowerCase().includes(needle)) : timed;
  const counts: Record<List, number | undefined> = {
    jannies: jannies.data?.length,
    banned: bans.data ? held.length : undefined,
    timeouts: bans.data ? timed.length : undefined
  };
  const adjust = (t: TimedRow, by: number) => run(() => api.adjustChatTimeout(name, t.name, by, t.guest));
  const words = Object.keys(LIST_TIPS) as List[];

  return (
    <section
      id="mod-lists-card"
      className="relative flex h-full min-w-0 flex-col gap-3 rounded-panel border border-primaryStroke bg-backgroundSecondary p-3 bubble:border-transparent md:p-4 md:bubble:bg-background"
    >
      <h3 className="sr-only">jannies, bans and timeouts</h3>
      <div className="shrink-0 overflow-x-auto">
        <div
          id="mod-lists-tabs"
          role="tablist"
          aria-label="show"
          onKeyDown={roveTabs}
          className="flex w-max min-w-full gap-1 border-b border-primaryStroke bubble:border-transparent"
        >
          {words.map((word) => {
            const on = list === word;
            const Icon = LIST_ICONS[word];
            const tip = LIST_TIPS[word];
            const tab = (
              <button
                id={`mod-lists-tab-${word}`}
                type="button"
                role="tab"
                aria-selected={on}
                aria-controls={on ? `mod-lists-panel-${word}` : undefined}
                tabIndex={on ? 0 : -1}
                onClick={() => {
                  setList(word);
                  if (word !== 'jannies') void bans.refetch();
                }}
                className={cn(TAB, on ? TAB_ON : TAB_OFF, 'flex shrink-0 items-center gap-1.5 whitespace-nowrap')}
              >
                <Icon aria-hidden size={14} className="shrink-0" />
                {LIST_WORDS[word]}
                {counts[word] !== undefined && <span className={COUNT}>{counts[word]}</span>}
              </button>
            );
            return tip ? (
              <Tooltip key={word} content={tip}>
                {tab}
              </Tooltip>
            ) : (
              <Fragment key={word}>{tab}</Fragment>
            );
          })}
        </div>
      </div>

      <div id={`mod-lists-panel-${list}`} role="tabpanel" aria-labelledby={`mod-lists-tab-${list}`} className="flex min-h-0 flex-1 flex-col gap-3">
        {list === 'jannies' && <JannySearch skip={skip} busy={busy} onPick={(who) => run(() => api.addStreamJanny(name, who))} />}
        {list === 'timeouts' && (
          <SearchInput
            id="mod-timeouts-search"
            label="find someone timed out"
            value={find}
            onChange={(e) => setFind(e.target.value)}
            onClear={() => setFind('')}
            maxLength={32}
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
          />
        )}

        <div className="min-h-0 flex-1 overflow-y-auto md:basis-0">
          {list === 'jannies' &&
            (jannies.isError ? (
              <p className="text-sm text-decrease">{messageOf(jannies.error)}</p>
            ) : jannies.data && jannies.data.length === 0 ? (
              <Empty id="mod-jannies-none">no jannies yet.</Empty>
            ) : (
              <ul id="mod-jannies" aria-label="jannies" className={cn(ROWS, !jannies.data && 'hidden')}>
                {(jannies.data ?? []).map((j) => (
                  <li key={j.name} className={ROW}>
                    <Face name={j.name} version={faces.get(j.name) ?? null} className={ROW_FACE} />
                    <div className={ROW_TEXT}>
                      <span className={ROW_NAME}>{j.name}</span>
                      <span className={ROW_WHAT}>added {ago(j.added_at)}</span>
                    </div>
                    <Button size="sm" variant="outline-danger" disabled={busy} onClick={() => void run(() => api.removeStreamJanny(name, j.name))} className="shrink-0">
                      remove
                    </Button>
                  </li>
                ))}
              </ul>
            ))}

          {list === 'banned' &&
            (bans.isError ? (
              <p className="text-sm text-decrease">{messageOf(bans.error)}</p>
            ) : bans.data && held.length === 0 ? (
              <Empty id="mod-bans-none">no bans.</Empty>
            ) : (
              <ul id="mod-bans" aria-label="banned" className={cn(ROWS, !bans.data && 'hidden')}>
                {held.map((h) => (
                  <li key={`${h.lift}:${h.guest ?? h.name}`} data-kind={h.kind} data-guest={h.guest} className={ROW}>
                    <Face name={h.name} version={h.guest ? null : (faces.get(h.name) ?? null)} className={ROW_FACE} />
                    <div className={ROW_TEXT}>
                      <ListedName name={h.name} guest={h.guest} />
                      <span className={ROW_WHAT}>
                        <Chip action={h.kind} />
                        {h.by ? ` by ${h.by}` : ''}
                        {h.at && (
                          <>
                            {' · '}
                            <When at={h.at} />
                          </>
                        )}
                        {h.reason && <span className="text-textTertiary"> · {h.reason}</span>}
                      </span>
                    </div>
                    {h.left === null ? (
                      <span className="shrink-0 text-sm text-textTertiary">until lifted</span>
                    ) : (
                      <span data-left={h.left} className="relative shrink-0 text-sm tabular-nums text-caution">
                        <span className="sr-only">time left </span>
                        {countdown(h.left)}
                      </span>
                    )}
                    <Button size="sm" variant="outline" disabled={busy} onClick={() => setAsking(h)} className="shrink-0">
                      {h.lift === 'ban' ? 'unban' : 'end timeout'}
                    </Button>
                  </li>
                ))}
              </ul>
            ))}

          {list === 'timeouts' &&
            (bans.isError ? (
              <p className="text-sm text-decrease">{messageOf(bans.error)}</p>
            ) : bans.data && timed.length === 0 ? (
              <Empty id="mod-timeouts-none">nobody timed out.</Empty>
            ) : bans.data && found.length === 0 ? (
              <Empty id="mod-timeouts-none">nobody found.</Empty>
            ) : (
              <ul id="mod-timeouts" aria-label="timed out" className={cn(ROWS, !bans.data && 'hidden')}>
                {found.map((t) => (
                  <li key={t.guest ?? t.name} data-guest={t.guest} data-left={t.left} className={ROW}>
                    <Face name={t.name} version={t.guest ? null : (faces.get(t.name) ?? null)} className={ROW_FACE} />
                    <div className={ROW_TEXT}>
                      <ListedName name={t.name} guest={t.guest} />
                      <span className={ROW_WHAT}>
                        <span className="tabular-nums text-caution">{leftWords(t.left)}</span>
                        {t.by ? ` · by ${t.by}` : ''}
                        {t.reason && <span className="text-textTertiary"> · {t.reason}</span>}
                      </span>
                    </div>
                    <Tooltip content="15 minutes less">
                      <Button
                        size="sm"
                        aria-label={`take 15 minutes off ${t.name}'s timeout`}
                        disabled={busy}
                        onClick={() => void adjust(t, -STEP_SECS)}
                        className={STEP_BUTTON}
                      >
                        <RiSubtractLine aria-hidden size={14} />
                      </Button>
                    </Tooltip>
                    <Tooltip content="15 minutes more">
                      <Button
                        size="sm"
                        aria-label={`add 15 minutes to ${t.name}'s timeout`}
                        disabled={busy}
                        onClick={() => void adjust(t, STEP_SECS)}
                        className={STEP_BUTTON}
                      >
                        <RiAddLine aria-hidden size={14} />
                      </Button>
                    </Tooltip>
                    <Button size="sm" variant="outline-danger" disabled={busy} onClick={() => void run(() => clearOf(name, t))} className="shrink-0">
                      clear
                    </Button>
                  </li>
                ))}
              </ul>
            ))}
        </div>
      </div>
      {asking && (
        <ConfirmDialog
          id="mod-lift"
          title={asking.lift === 'ban' ? `unban ${asking.name}?` : `end ${asking.name}'s timeout?`}
          message={asking.lift === 'ban' ? 'they can talk in this chat again.' : 'they can talk again right away.'}
          yes={asking.lift === 'ban' ? 'yes, unban' : 'yes, end it'}
          onYes={() => {
            const row = asking;
            setAsking(null);
            void run(() => liftOf(name, row));
          }}
          onNo={() => setAsking(null)}
        />
      )}
    </section>
  );
}

export function ModTab({ name }: { name: string }) {
  const client = useQueryClient();
  const jannies = useQuery({ queryKey: ['jannies', name], queryFn: () => api.streamJannies(name), retry: false });
  const bans = useQuery({ queryKey: ['chat-bans', name], queryFn: () => api.chatBans(name), retry: false });
  const log = useQuery({ queryKey: ['mod-log', name], queryFn: () => api.modLog(name), retry: false });
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const [filter, setFilter] = useState<Filter>('all');

  const listed = [
    ...(jannies.data ?? []).map((j) => j.name),
    ...(bans.data?.bans ?? []).flatMap((b) => (b.guest ? [] : [b.name])),
    ...(bans.data?.timeouts ?? []).flatMap((t) => (t.guest ? [] : [t.name]))
  ];
  const faces = useFaces([...new Set(listed)]);
  const live =
    filter === 'active'
      ? standing(
          log.data ?? [],
          new Set((bans.data?.bans ?? []).map((b) => b.guest ?? b.name)),
          new Set((bans.data?.timeouts ?? []).map((t) => t.guest ?? t.name)),
          new Set((jannies.data ?? []).map((j) => j.name))
        )
      : null;
  const rows = (log.data ?? []).filter((row) => (live ? live.has(row) : shows(filter, row.action)));

  const run = async (what: () => Promise<unknown>) => {
    setBusy(true);
    setStatus('');
    try {
      await what();
    } catch (err) {
      setStatus(messageOf(err));
    } finally {
      setBusy(false);
      void client.invalidateQueries({ queryKey: ['jannies', name] });
      void client.invalidateQueries({ queryKey: ['chat-bans', name] });
      void client.invalidateQueries({ queryKey: ['mod-log', name] });
      void client.invalidateQueries({ queryKey: ['chat-mode', name] });
    }
  };

  const chip = (word: Filter) => (
    <FilterChip key={word} word={word} picked={filter === word} onPick={() => setFilter(word)} className={cn(word === 'deletes' && 'md:ml-auto')} />
  );

  return (
    <div id="mod-tab" className="relative flex flex-col gap-4">
      <div className="grid grid-cols-1 items-stretch gap-4 md:grid-cols-2">
        <WelcomeSection />

        <ListsCard name={name} jannies={jannies} bans={bans} faces={faces} busy={busy} run={run} />
      </div>

      <ChatModeSection name={name} busy={busy} run={run} />

      <p id="mod-status" aria-live="polite" className="sr-only">
        {status}
      </p>
      {status && <NoticeDialog id="mod-status-dialog" title="not done" message={status} onClose={() => setStatus('')} />}

      <Card id="mod-log-card" title="mod log" count={log.data ? rows.length : undefined}>
        <div id="mod-log-filters" role="group" aria-label="show" className="flex flex-wrap gap-2">
          {FILTERS.map(chip)}
        </div>
        {log.isError ? (
          <p className="text-sm text-decrease">{messageOf(log.error)}</p>
        ) : log.data && rows.length === 0 ? (
          <p className="text-sm text-textTertiary">nothing yet.</p>
        ) : (
          <div className={cn(ROWS, !log.data && 'hidden')}>
            <table id="mod-log" className="w-full table-fixed border-collapse text-sm max-md:hidden">
              <colgroup>
                <col className="w-[96px]" />
                <col className="w-[22%]" />
                <col className="w-[120px]" />
                <col className="w-[22%]" />
                <col />
              </colgroup>
              <thead>
                <tr className="border-b border-primaryStroke bubble:border-transparent text-left text-xs uppercase tracking-wide text-textSecondary">
                  <th className="px-3 py-2 font-semibold">when</th>
                  <th className="py-2 pr-3 font-semibold">who</th>
                  <th className="py-2 pr-3 font-semibold">action</th>
                  <th className="py-2 pr-3 font-semibold">target</th>
                  <th className="py-2 pr-3 font-semibold">detail</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row, i) => (
                  <tr key={`${row.at}-${i}`} data-action={row.action} className="border-b border-primaryStroke last:border-b-0 bubble:border-transparent">
                    <td className="px-3 py-2 text-textTertiary">
                      <When at={row.at} />
                    </td>
                    <td className="truncate py-2 pr-3">{row.actor}</td>
                    <td className="py-2 pr-3">
                      <Chip action={row.action} />
                    </td>
                    <td className="truncate py-2 pr-3">
                      {row.target}
                      {row.guest && <span className={cn(GUEST, 'ml-1.5')}>guest</span>}
                    </td>
                    <td className="py-2 pr-3 text-textSecondary">
                      <Detail text={detailOf(row)} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <ul id="mod-log-rows" aria-label="mod log" className="md:hidden">
              {rows.map((row, i) => (
                <li
                  key={`${row.at}-${i}`}
                  data-action={row.action}
                  className="flex flex-col gap-0.5 border-b border-primaryStroke px-3 py-2 text-sm last:border-b-0 bubble:border-transparent"
                >
                  <div className="flex items-center gap-2">
                    <span className="min-w-0 truncate font-semibold">{row.actor}</span>
                    <Chip action={row.action} />
                    <span className="ml-auto shrink-0 text-xs text-textTertiary">
                      <When at={row.at} />
                    </span>
                  </div>
                  <p className="truncate text-textSecondary">
                    {row.target}
                    {row.guest && <span className={cn(GUEST, 'ml-1.5')}>guest</span>}
                    {detailOf(row) && ` · ${detailOf(row)}`}
                  </p>
                </li>
              ))}
            </ul>
          </div>
        )}
      </Card>
    </div>
  );
}
