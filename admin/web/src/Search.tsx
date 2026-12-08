import { RiFileCopyLine, RiSearchLine } from '@remixicon/react';
import { useEffect, useState } from 'react';

import { ApiError, avatarUrl, groupIconUrl, type GroupRow, type Page, searchGroups, searchUsers, type UserRow } from './api';
import { cn } from './cn';
import { Header } from './Header';
import { go, groupPath, linkClick, userPath } from './nav';
import { Button, Chip, Face, GroupIcon, Tooltip } from './ui';

type Kind = 'users' | 'groups';

const DEBOUNCE_MS = 250;

function day(at: string): string {
  return new Date(at).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

export function Search({ name, onOut, onRefused, hidden }: { name: string; onOut: () => void; onRefused: () => void; hidden?: boolean }) {
  const [kind, setKind] = useState<Kind>('users');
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

  const current = kind === 'users' ? users : groups;

  return (
    <div className={cn('mx-auto min-h-dvh', hidden ? 'hidden' : 'flex', 'w-full max-w-6xl flex-col gap-4 px-4 py-4 md:px-6')} >
      <Header name={name} onOut={onOut} />

      <div className="flex flex-col gap-3 md:flex-row md:items-center">
        <div role="tablist" aria-label="search" className="flex shrink-0 gap-1">
          {(['users', 'groups'] as const).map((k) => (
            <button
              key={k}
              id={`tab-${k}`}
              role="tab"
              type="button"
              aria-selected={kind === k}
              onClick={() => {
                setKind(k);
                setPage(1);
              }}
              className={cn(
                'h-11 rounded-control border px-4 text-sm font-semibold transition-[color,background-color,border-color,transform] duration-100 active:scale-[0.97] motion-reduce:active:scale-100 md:h-8',
                'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primaryBlue',
                kind === k ? 'border-primaryBlue bg-primaryBlue/10 text-primaryBlue' : 'border-primaryStroke text-textSecondary hover:bg-backgroundTertiary hover:text-textPrimary'
              )}
            >
              {k}
            </button>
          ))}
        </div>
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
      <table id="users" className="w-full min-w-[760px] text-sm">
        <thead className="border-b border-primaryStroke bg-backgroundSecondary">
          <tr>
            <th className={TH}>name</th>
            <th className={TH}>id</th>
            <th className={TH}>joined</th>
            <th className={TH}>owns</th>
            <th className={TH}>in</th>
            <th className={TH}>login</th>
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
              <td className={cn(TD, 'tabular-nums')}>{u.owned_groups}</td>
              <td className={cn(TD, 'tabular-nums')}>{u.groups}</td>
              <td className={cn(TD, 'text-textSecondary')}>
                <span className="block">{u.providers.length ? u.providers.join(', ') : 'password'}</span>
                {u.emails.map((e) => (
                  <span key={e} className="block max-w-[14rem] truncate text-xs text-textTertiary">
                    {e}
                  </span>
                ))}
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
