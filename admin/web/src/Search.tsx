import { RiDiscordLine, RiFileCopyLine, RiGoogleLine, RiKey2Line, RiKickLine, RiLoginBoxLine, type RemixiconComponentType, RiSearchLine, RiTwitchLine } from '@remixicon/react';
import { useEffect, useState } from 'react';

import { ApiError, avatarUrl, groupIconUrl, type GroupRow, type Page, searchGroups, searchUsers, type UserRow } from './api';
import { cn } from './cn';
import { go, groupPath, linkClick, userPath } from './nav';
import { Button, Chip, Face, GroupIcon, HereDot, Tooltip } from './ui';

export type Kind = 'users' | 'groups';

const DEBOUNCE_MS = 250;

function day(at: string): string {
  return new Date(at).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

function exact(at: string): string {
  return new Date(at).toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

const STEPS: [number, string][] = [
  [60, 's'],
  [60, 'm'],
  [24, 'h'],
  [30, 'd'],
  [12, 'mo'],
  [Infinity, 'y']
];

export function ago(at: string, now = Date.now()): string {
  let n = Math.max(0, Math.floor((now - new Date(at).getTime()) / 1000));
  if (n < 60) return 'just now';
  for (const [size, unit] of STEPS) {
    if (n < size) return `${n}${unit} ago`;
    n = Math.floor(n / size);
  }
  return `${n}y ago`;
}

const METHOD_ICONS: Record<string, RemixiconComponentType> = {
  password: RiKey2Line,
  twitch: RiTwitchLine,
  discord: RiDiscordLine,
  google: RiGoogleLine,
  kick: RiKickLine
};

export function Method({ name }: { name: string }) {
  const Icon = METHOD_ICONS[name] ?? RiLoginBoxLine;
  return (
    <Tooltip content={name}>
      <span tabIndex={0} role="img" aria-label={name} className="login-method inline-flex h-6 w-6 items-center justify-center rounded-control border border-primaryStroke text-textSecondary focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primaryBlue">
        <Icon aria-hidden size={14} />
      </span>
    </Tooltip>
  );
}

function LastActive({ at, here }: { at: string | null; here: boolean }) {
  return (
    <span className="flex items-center gap-2">
      {here ? (
        <HereDot />
      ) : (
        <span aria-hidden className="away-dot inline-flex h-4 w-4 shrink-0 items-center justify-center">
          <span className="h-2 w-2 bg-textTertiary/60" />
        </span>
      )}
      {at ? (
        <Tooltip content={exact(at)}>
          <span tabIndex={0} className="last-active tabular-nums">
            {here ? 'now' : ago(at)}
          </span>
        </Tooltip>
      ) : (
        <span className="text-textTertiary">{here ? 'now' : 'never'}</span>
      )}
    </span>
  );
}

export function Search({ kind, onRefused, hidden }: { kind: Kind; onRefused: () => void; hidden?: boolean }) {
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  const [users, setUsers] = useState<Page<UserRow> | null>(null);
  const [groups, setGroups] = useState<Page<GroupRow> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    setBusy(true);
    const t = window.setTimeout(() => {
      const done = () => live && setBusy(false);
      const fail = (err: unknown) => {
        if (!live) return;
        if (err instanceof ApiError && err.status === 403) return onRefused();
        setError(err instanceof ApiError ? err.message : 'search failed');
      };
      setError(null);
      if (kind === 'users') {
        searchUsers(q, page)
          .then((p) => live && setUsers(p))
          .catch(fail)
          .finally(done);
      } else {
        searchGroups(q, page)
          .then((p) => live && setGroups(p))
          .catch(fail)
          .finally(done);
      }
    }, DEBOUNCE_MS);
    return () => {
      live = false;
      window.clearTimeout(t);
    };
  }, [kind, q, page, onRefused]);

  useEffect(() => setPage(1), [kind]);

  const current = kind === 'users' ? users : groups;

  return (
    <div id="search-page" className={cn(hidden ? 'hidden' : 'flex', 'min-h-0 flex-1 flex-col gap-4')}>

      <div className="flex flex-col gap-3 md:flex-row md:items-center">
        <label className="relative flex-1">
          <span className="sr-only">search {kind}</span>
          <RiSearchLine aria-hidden size={16} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-textTertiary" />
          <input
            id="search"
            type="search"
            autoFocus={!hidden}
            value={q}
            placeholder={kind === 'users' ? 'name, id or email' : 'name, title, tag or owner'}
            onChange={(e) => {
              setQ(e.target.value);
              setPage(1);
            }}
            className="h-11 w-full rounded-control border border-primaryStroke bg-backgroundSecondary pl-9 pr-3 text-sm text-textPrimary placeholder:text-textTertiary md:h-8"
          />
        </label>
      </div>

      <p aria-live="polite" className={cn('text-sm text-decrease', !error && 'sr-only')}>
        {error}
      </p>

      <section aria-busy={busy} className={cn('min-h-0 flex-1 transition-opacity', busy && 'opacity-60')}>
        {kind === 'users' ? <Users page={users} /> : <Groups page={groups} />}
      </section>

      <footer className="flex items-center justify-end gap-2 pb-2">
        <span id="page" className="text-sm text-textSecondary">
          page {page}
        </span>
        <Button id="prev" disabled={page <= 1 || busy} onClick={() => setPage((p) => Math.max(1, p - 1))}>
          prev
        </Button>
        <Button id="next" disabled={!current?.more || busy} onClick={() => setPage((p) => p + 1)}>
          next
        </Button>
      </footer>
    </div>
  );
}

function Empty() {
  return <p className="py-10 text-center text-sm text-textTertiary">nothing found</p>;
}

export function CopyId({ id }: { id: string }) {
  const [done, setDone] = useState(false);
  return (
    <Tooltip content={done ? 'copied' : 'copy id'}>
      <button
        type="button"
        aria-label="copy id"
        onClick={() => {
          navigator.clipboard?.writeText(id).then(() => {
            setDone(true);
            window.setTimeout(() => setDone(false), 1200);
          });
        }}
        className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-control border border-primaryStroke text-textSecondary transition-[color,background-color,border-color,transform] duration-100 hover:bg-backgroundTertiary hover:text-textPrimary active:scale-[0.97] motion-reduce:active:scale-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primaryBlue max-md:h-11 max-md:w-11"
      >
        <RiFileCopyLine aria-hidden size={14} />
      </button>
    </Tooltip>
  );
}

const TH = 'px-3 py-2 text-left text-xs font-semibold text-textTertiary';
const TD = 'px-3 py-2 align-middle';

function rowClick(path: string) {
  return (e: React.MouseEvent<HTMLTableRowElement>) => {
    if (e.defaultPrevented || (e.target as Element).closest('a, button')) return;
    if (window.getSelection()?.toString()) return;
    if (e.button === 1 || (e.button === 0 && (e.metaKey || e.ctrlKey))) {
      window.open(path, '_blank', 'noopener');
      return;
    }
    if (e.button === 0) go(path);
  };
}

function Users({ page }: { page: Page<UserRow> | null }) {
  if (!page) return null;
  if (!page.rows.length) return <Empty />;
  return (
    <div className="overflow-x-auto rounded-card border border-primaryStroke">
      <table id="users" className="w-full min-w-[680px] text-sm">
        <thead className="border-b border-primaryStroke bg-backgroundSecondary">
          <tr>
            <th className={TH}>name</th>
            <th className={TH}>id</th>
            <th className={TH}>joined</th>
            <th className={TH}>last active</th>
            <th className={cn(TH, 'w-px whitespace-nowrap')}>login</th>
            <th className={TH}>flags</th>
          </tr>
        </thead>
        <tbody>
          {page.rows.map((u) => (
            <tr key={u.id} onClick={rowClick(userPath(u.id))} onAuxClick={rowClick(userPath(u.id))} className="cursor-pointer border-b border-primaryStroke last:border-b-0 hover:bg-backgroundSecondary">
              <td className={TD}>
                <a href={userPath(u.id)} onClick={linkClick(userPath(u.id))} className="user-link flex items-center gap-2 font-semibold hover:text-primaryBlue">
                  <Face name={u.name} src={avatarUrl(u.name, u.avatar)} />
                  <span className="truncate">{u.name}</span>
                </a>
              </td>
              <td className={TD}>
                <span className="flex items-center gap-2">
                  <code className="max-w-[9rem] truncate font-code text-xs text-textSecondary">{u.id}</code>
                  <CopyId id={u.id} />
                </span>
              </td>
              <td className={cn(TD, 'whitespace-nowrap text-textSecondary')}>{day(u.created_at)}</td>
              <td className={cn(TD, 'whitespace-nowrap text-textSecondary')}>
                <LastActive at={u.last_active} here={u.here} />
              </td>
              <td className={cn(TD, 'w-px')}>
                <span className="flex gap-1">
                  {(u.providers.length ? u.providers : ['password']).map((p) => (
                    <Method key={p} name={p} />
                  ))}
                </span>
              </td>
              <td className={TD}>
                <span className="flex flex-wrap gap-1">
                  {u.janny && <Chip tone="green">janny</Chip>}
                  {u.test && <Chip>test</Chip>}
                </span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Groups({ page }: { page: Page<GroupRow> | null }) {
  if (!page) return null;
  if (!page.rows.length) return <Empty />;
  return (
    <div className="overflow-x-auto rounded-card border border-primaryStroke">
      <table id="groups" className="w-full min-w-[760px] text-sm">
        <thead className="border-b border-primaryStroke bg-backgroundSecondary">
          <tr>
            <th className={TH}>group</th>
            <th className={TH}>badge</th>
            <th className={TH}>owner</th>
            <th className={TH}>members</th>
            <th className={TH}>made</th>
            <th className={TH}>flags</th>
          </tr>
        </thead>
        <tbody>
          {page.rows.map((g) => (
            <tr key={g.name} onClick={rowClick(groupPath(g.name))} onAuxClick={rowClick(groupPath(g.name))} className="group-row cursor-pointer border-b border-primaryStroke last:border-b-0 hover:bg-backgroundSecondary">
              <td className={TD}>
                <span className="flex items-center gap-2">
                  <GroupIcon badge={g.badge} color={g.color} src={groupIconUrl(g.name, g.icon)} />
                  <span className="min-w-0">
                    <a href={groupPath(g.name)} onClick={linkClick(groupPath(g.name))} className="group-link block font-semibold hover:text-primaryBlue">
                      {g.title || g.name}
                    </a>
                    <code className="block font-code text-xs text-textTertiary">{g.name}</code>
                  </span>
                </span>
              </td>
              <td className={TD}>
                <span className="inline-flex h-6 items-center rounded-control px-2 text-xs font-bold text-white" style={{ backgroundColor: g.color }}>
                  {g.badge}
                </span>
              </td>
              <td className={cn(TD, 'text-textSecondary')}>{g.owners.length ? g.owners.join(', ') : 'none'}</td>
              <td className={cn(TD, 'tabular-nums')}>{g.members}</td>
              <td className={cn(TD, 'whitespace-nowrap text-textSecondary')}>{day(g.created_at)}</td>
              <td className={TD}>
                <span className="flex flex-wrap gap-1">
                  {!g.public && <Chip>private</Chip>}
                  {g.adult && <Chip tone="red">adult</Chip>}
                </span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
