import { RiExternalLinkLine } from '@remixicon/react';
import { type ReactNode, useCallback, useEffect, useState } from 'react';

import {
  addToGroup,
  ApiError,
  avatarUrl,
  getUser,
  groupIconUrl,
  type GroupRow,
  groupRoles,
  MAIN_SITE,
  type Membership,
  type Person,
  removeFromGroup,
  type Role,
  searchGroups,
  type UserDetail
} from './api';
import { cn } from './cn';
import { Header } from './Header';
import { linkClick, userPath } from './nav';
import { CopyId } from './Search';
import { Avatar, Button, Chip, Tooltip } from './ui';

const DEBOUNCE_MS = 250;
const PICKS = 8;

function when(at: string | null): string {
  if (!at) return 'never';
  return new Date(at).toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

function day(at: string | null): string {
  if (!at) return 'unknown';
  return new Date(at).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

function Section({ id, heading, count, children, className }: { id: string; heading: string; count?: number; children: ReactNode; className?: string }) {
  return (
    <section id={id} aria-labelledby={`${id}-title`} className={cn('flex flex-col gap-3 rounded-panel border border-primaryStroke bg-backgroundSecondary p-4', className)}>
      <h2 id={`${id}-title`} className="flex items-center gap-2 text-sm font-semibold text-textPrimary">
        {heading}
        {count !== undefined && <span className="tabular-nums text-textTertiary">{count}</span>}
      </h2>
      {children}
    </section>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <dt className="text-xs font-semibold text-textTertiary">{label}</dt>
      <dd className="min-w-0 break-words text-sm text-textPrimary">{children}</dd>
    </div>
  );
}

function None({ children = 'none' }: { children?: ReactNode }) {
  return <p className="text-sm text-textTertiary">{children}</p>;
}

export function UserPage({ id, name, onOut, onRefused, onBack }: { id: string; name: string; onOut: () => void; onRefused: () => void; onBack: () => void }) {
  const [detail, setDetail] = useState<UserDetail | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    getUser(id)
      .then((d) => {
        setDetail(d);
        setError(null);
      })
      .catch((err: unknown) => {
        if (err instanceof ApiError && err.status === 403) return onRefused();
        setError(err instanceof ApiError ? err.message : 'could not load this user');
      });
  }, [id, onRefused]);

  useEffect(() => {
    setDetail(null);
    load();
  }, [load]);

  return (
    <div className="mx-auto flex min-h-dvh w-full max-w-6xl flex-col gap-4 px-4 py-4 md:px-6">
      <Header name={name} onOut={onOut} onBack={onBack} />
      {error && (
        <p id="user-error" role="alert" className="text-sm text-decrease">
          {error}
        </p>
      )}
      {!detail && !error && (
        <p id="loading" className="py-10 text-center text-sm text-textSecondary">
          loading
        </p>
      )}
      {detail && <Detail d={detail} reload={load} onRefused={onRefused} />}
    </div>
  );
}

function Detail({ d, reload, onRefused }: { d: UserDetail; reload: () => void; onRefused: () => void }) {
  const u = d.user;
  const display = d.oauth.find((o) => o.display_name)?.display_name ?? null;
  return (
    <div id="user" className="flex flex-col gap-4">
      <section aria-label="profile" className="flex flex-col gap-4 rounded-panel border border-primaryStroke bg-backgroundSecondary p-4 md:flex-row md:items-start">
        <Avatar name={u.name} src={avatarUrl(u.name, u.avatar)} size={72} />
        <div className="flex min-w-0 flex-1 flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <h2 id="user-name" className="truncate text-xl font-semibold">
              {u.name}
            </h2>
            {display && display !== u.name && <span className="text-sm text-textSecondary">{display}</span>}
            <Tooltip content="open on the site">
              <a
                href={`${MAIN_SITE}/watch/${encodeURIComponent(u.name)}`}
                target="_blank"
                rel="noreferrer"
                aria-label="open on the site"
                className="inline-flex h-8 w-8 items-center justify-center rounded-control border border-primaryStroke text-textSecondary transition-[color,background-color,transform] duration-100 hover:bg-backgroundTertiary hover:text-textPrimary active:scale-[0.97] motion-reduce:active:scale-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primaryBlue max-md:h-11 max-md:w-11"
              >
                <RiExternalLinkLine aria-hidden size={14} />
              </a>
            </Tooltip>
          </div>
          <div className="flex flex-wrap gap-1">
            <Chip tone={u.status === 'online' ? 'green' : 'plain'}>{u.status}</Chip>
            {d.stream.live && <Chip tone="red">live</Chip>}
            {u.janny_since && <Chip tone="green">site janny</Chip>}
            {u.test && <Chip>test</Chip>}
            {d.primary && <Chip tone="blue">primary {d.primary}</Chip>}
          </div>
          <span className="flex items-center gap-2">
            <code id="user-id" className="min-w-0 truncate font-code text-xs text-textSecondary">
              {u.id}
            </code>
            <CopyId id={u.id} />
          </span>
          {u.bio && <p className="text-sm text-textPrimary">{u.bio}</p>}
          {u.about && <p className="whitespace-pre-wrap text-sm text-textSecondary">{u.about}</p>}
          {u.offline_note && <p className="text-sm text-textTertiary">offline note: {u.offline_note}</p>}
        </div>
        <dl className="grid shrink-0 grid-cols-2 gap-x-6 gap-y-2 md:w-72">
          <Field label="joined">{day(u.created_at)}</Field>
          <Field label="last seen">{when(u.last_seen)}</Field>
          <Field label="renamed">{u.renamed_at ? day(u.renamed_at) : 'never'}</Field>
          <Field label="chat">{u.chat_mode}</Field>
          <Field label="messages">{d.counts.messages.toLocaleString()}</Field>
          <Field label="dms">
            {d.counts.dms_sent.toLocaleString()} sent, {d.counts.dms_received.toLocaleString()} in
          </Field>
          <Field label="groups">{d.counts.groups}</Field>
          <Field label="followers">
            {d.counts.followers} · follows {d.counts.following}
          </Field>
        </dl>
      </section>

      <div className="grid gap-4 md:grid-cols-2">
        <Groups d={d} reload={reload} onRefused={onRefused} />
        <Friends d={d} />
        <Moderation d={d} />
        <Stream d={d} />
        <Section id="accounts" heading="linked accounts" count={d.oauth.length}>
          {d.oauth.length ? (
            <ul className="flex flex-col gap-2">
              {d.oauth.map((o) => (
                <li key={`${o.provider}-${o.linked_at}`} className="flex flex-wrap items-center gap-2 text-sm">
                  <Chip tone="blue">{o.provider}</Chip>
                  <span className="text-textPrimary">{o.display_name ?? 'no name'}</span>
                  {o.email && <span className="truncate text-textSecondary">{o.email}</span>}
                  <span className="ml-auto text-xs text-textTertiary">{day(o.linked_at)}</span>
                </li>
              ))}
            </ul>
          ) : (
            <None>password login only</None>
          )}
        </Section>
        <Section id="audit" heading="admin log" count={d.audit.length}>
          {d.audit.length ? (
            <ul className="flex flex-col gap-1.5">
              {d.audit.map((a) => (
                <li key={`${a.at}-${a.action}-${a.group}`} className="flex flex-wrap items-center gap-2 text-sm">
                  <Chip tone={a.action === 'group.add' ? 'green' : 'red'}>{a.action === 'group.add' ? 'added' : 'removed'}</Chip>
                  <span className="font-semibold">{a.group}</span>
                  <span className="text-textSecondary">as {a.role.length > 12 ? 'role' : a.role}</span>
                  <span className="ml-auto text-xs text-textTertiary">
                    {a.actor} · {when(a.at)}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <None>no admin changes yet</None>
          )}
        </Section>
      </div>
    </div>
  );
}

function GroupLine({ g, userId, onDone, onError }: { g: Membership; userId: string; onDone: () => void; onError: (m: string) => void }) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const remove = () => {
    setBusy(true);
    removeFromGroup(userId, g.name)
      .then(onDone)
      .catch((err: unknown) => onError(err instanceof ApiError ? err.message : 'remove failed'))
      .finally(() => {
        setBusy(false);
        setAsking(false);
      });
  };
  return (
    <li data-group={g.name} className="flex flex-wrap items-center gap-2 border-b border-primaryStroke pb-2 last:border-b-0 last:pb-0">
      <span className="inline-flex h-6 items-center rounded-control px-2 text-xs font-bold text-white" style={{ backgroundColor: g.color }}>
        {g.badge}
      </span>
      <span className="min-w-0 flex-1">
        <a href={`${MAIN_SITE}/groups/${encodeURIComponent(g.name)}`} target="_blank" rel="noreferrer" className="block truncate text-sm font-semibold hover:text-primaryBlue">
          {g.title || g.name}
        </a>
        <span className="block text-xs text-textTertiary">joined {day(g.joined_at)}</span>
      </span>
      <span className="flex flex-wrap gap-1">
        {g.owner ? <Chip tone="blue">owner</Chip> : <Chip>member</Chip>}
        {g.primary && <Chip tone="green">primary</Chip>}
        {g.roles.map((r) => (
          <span key={r.id} className="inline-flex h-6 items-center gap-1 rounded-control border border-primaryStroke px-2 text-xs font-semibold text-textSecondary">
            <span aria-hidden className="h-2 w-2 rounded-avatar" style={{ backgroundColor: r.color }} />
            {r.name}
          </span>
        ))}
      </span>
      {asking ? (
        <span className="flex gap-1">
          <Button className="remove-yes border-decrease text-decrease" disabled={busy} onClick={remove}>
            remove
          </Button>
          <Button disabled={busy} onClick={() => setAsking(false)}>
            keep
          </Button>
        </span>
      ) : (
        <Button className="remove" aria-label={`remove from ${g.name}`} onClick={() => setAsking(true)}>
          remove
        </Button>
      )}
    </li>
  );
}

function Groups({ d, reload, onRefused }: { d: UserDetail; reload: () => void; onRefused: () => void }) {
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fail = (m: string) => {
    setError(m);
    if (m === 'log in needed') onRefused();
  };
  return (
    <Section id="groups" heading="groups" count={d.groups.length}>
      {d.groups.length ? (
        <ul className="flex flex-col gap-2">
          {d.groups.map((g) => (
            <GroupLine
              key={g.name}
              g={g}
              userId={d.user.id}
              onDone={() => {
                setError(null);
                reload();
              }}
              onError={fail}
            />
          ))}
        </ul>
      ) : (
        <None>in no groups</None>
      )}
      <p id="groups-error" aria-live="polite" className={cn('text-sm text-decrease', !error && 'sr-only')}>
        {error}
      </p>
      {adding ? (
        <AddGroup
          userId={d.user.id}
          have={d.groups.map((g) => g.name)}
          onCancel={() => setAdding(false)}
          onDone={() => {
            setAdding(false);
            setError(null);
            reload();
          }}
          onError={fail}
          onPick={() => setError(null)}
        />
      ) : (
        <Button id="add-group" variant="outline" className="self-start" onClick={() => setAdding(true)}>
          add to group
        </Button>
      )}
    </Section>
  );
}

function Choice({ on, onClick, children, className }: { on: boolean; onClick: () => void; children: ReactNode; className?: string }) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={on}
      onClick={onClick}
      className={cn(
        'inline-flex h-11 items-center gap-1.5 rounded-control border px-3 text-sm font-semibold transition-[color,background-color,border-color,transform] duration-100 active:scale-[0.97] motion-reduce:active:scale-100 md:h-8',
        'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primaryBlue',
        on ? 'border-primaryBlue bg-primaryBlue/10 text-primaryBlue' : 'border-primaryStroke text-textSecondary hover:bg-backgroundTertiary hover:text-textPrimary',
        className
      )}
    >
      {children}
    </button>
  );
}

function AddGroup({ userId, have, onCancel, onDone, onError, onPick }: { userId: string; have: string[]; onCancel: () => void; onDone: () => void; onError: (m: string) => void; onPick: () => void }) {
  const [q, setQ] = useState('');
  const [found, setFound] = useState<GroupRow[]>([]);
  const [group, setGroup] = useState<GroupRow | null>(null);
  const [roles, setRoles] = useState<Role[]>([]);
  const [role, setRole] = useState('member');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (group) return;
    let live = true;
    const t = window.setTimeout(() => {
      searchGroups(q, 1)
        .then((p) => live && setFound(p.rows.filter((g) => g.name !== 'bot' && !have.includes(g.name)).slice(0, PICKS)))
        .catch(() => live && setFound([]));
    }, DEBOUNCE_MS);
    return () => {
      live = false;
      window.clearTimeout(t);
    };
  }, [q, group, have]);

  useEffect(() => {
    if (!group) return;
    let live = true;
    setRoles([]);
    setRole('member');
    groupRoles(group.name)
      .then((r) => live && setRoles(r.roles))
      .catch(() => live && setRoles([]));
    return () => {
      live = false;
    };
  }, [group]);

  const add = () => {
    if (!group || busy) return;
    setBusy(true);
    addToGroup(userId, group.name, role)
      .then(onDone)
      .catch((err: unknown) => onError(err instanceof ApiError ? err.message : 'add failed'))
      .finally(() => setBusy(false));
  };

  return (
    <div id="add-panel" className="flex flex-col gap-3 rounded-card border border-primaryStroke bg-background p-3">
      {group ? (
        <div className="flex items-center gap-2">
          <Avatar name={group.title || group.name} src={groupIconUrl(group.name, group.icon)} />
          <span className="min-w-0 flex-1 truncate text-sm font-semibold">{group.title || group.name}</span>
          <Button id="change-group" onClick={() => setGroup(null)}>
            change
          </Button>
        </div>
      ) : (
        <>
          <label htmlFor="group-search" className="sr-only">
            find a group
          </label>
          <input
            id="group-search"
            type="search"
            autoFocus
            placeholder="group"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            className="h-11 w-full rounded-control border border-primaryStroke bg-backgroundSecondary px-3 text-sm text-textPrimary placeholder:text-textTertiary md:h-8"
          />
          <div role="listbox" aria-label="groups" className="flex flex-col gap-1">
            {found.length ? (
              found.map((g) => (
                <button
                  key={g.name}
                  type="button"
                  role="option"
                  aria-selected={false}
                  data-pick={g.name}
                  onClick={() => {
                    onPick();
                    setGroup(g);
                  }}
                  className="flex h-11 items-center gap-2 rounded-control px-2 text-left text-sm transition-[color,background-color,transform] duration-100 hover:bg-backgroundTertiary active:scale-[0.97] motion-reduce:active:scale-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primaryBlue md:h-9"
                >
                  <Avatar name={g.title || g.name} src={groupIconUrl(g.name, g.icon)} />
                  <span className="min-w-0 flex-1 truncate font-semibold">{g.title || g.name}</span>
                  <span className="text-xs tabular-nums text-textTertiary">{g.members}</span>
                </button>
              ))
            ) : (
              <None>no groups to add</None>
            )}
          </div>
        </>
      )}
      {group && (
        <div role="radiogroup" aria-label="role" className="flex flex-wrap gap-1">
          <Choice on={role === 'member'} onClick={() => setRole('member')}>
            member
          </Choice>
          <Choice on={role === 'owner'} onClick={() => setRole('owner')}>
            owner
          </Choice>
          {roles.map((r) => (
            <Choice key={r.id} on={role === r.id} onClick={() => setRole(r.id)}>
              <span aria-hidden className="h-2 w-2 rounded-avatar" style={{ backgroundColor: r.color }} />
              {r.name}
            </Choice>
          ))}
        </div>
      )}
      <div className="flex gap-2">
        <Button id="confirm-add" variant="primary" disabled={!group || busy} onClick={add}>
          add
        </Button>
        <Button onClick={onCancel}>cancel</Button>
      </div>
    </div>
  );
}

function People({ id, people, empty }: { id: string; people: Person[]; empty: string }) {
  if (!people.length) return <None>{empty}</None>;
  return (
    <ul id={id} className="flex flex-col gap-1">
      {people.map((p) => (
        <li key={p.id}>
          <a
            href={userPath(p.id)}
            onClick={linkClick(userPath(p.id))}
            className="person flex h-11 items-center gap-2 rounded-control px-2 text-sm transition-[color,background-color] duration-100 hover:bg-backgroundTertiary focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primaryBlue md:h-9"
          >
            <Avatar name={p.name} src={avatarUrl(p.name, p.avatar)} />
            <span className="min-w-0 flex-1 truncate font-semibold">{p.name}</span>
            {p.since && <span className="text-xs text-textTertiary">{day(p.since)}</span>}
          </a>
        </li>
      ))}
    </ul>
  );
}

function Friends({ d }: { d: UserDetail }) {
  return (
    <Section id="friends" heading="friends" count={d.friends.length}>
      <People id="friend-list" people={d.friends} empty="no friends yet" />
      <h3 className="flex items-center gap-2 text-xs font-semibold text-textTertiary">
        requests sent <span className="tabular-nums">{d.requests_sent.length}</span>
      </h3>
      <People id="sent-list" people={d.requests_sent} empty="none waiting" />
      <h3 className="flex items-center gap-2 text-xs font-semibold text-textTertiary">
        requests received <span className="tabular-nums">{d.requests_received.length}</span>
      </h3>
      <People id="received-list" people={d.requests_received} empty="none waiting" />
      {d.follows_capped && <p className="text-xs text-textTertiary">showing the first 600 follows</p>}
    </Section>
  );
}

function Moderation({ d }: { d: UserDetail }) {
  const rows: { key: string; tone: 'red' | 'plain' | 'green'; what: string; where: string; note: string; at: string }[] = [
    ...d.bans.map((b) => ({ key: `b-${b.group}`, tone: 'red' as const, what: 'banned', where: b.group, note: b.reason, at: `${day(b.at)}${b.by ? ` by ${b.by}` : ''}` })),
    ...d.timeouts.map((t) => ({ key: `t-${t.group}`, tone: 'plain' as const, what: 'timed out', where: t.group, note: t.reason, at: `until ${when(t.until)}` })),
    ...d.stream_bans.map((b) => ({ key: `sb-${b.stream}`, tone: 'red' as const, what: 'stream ban', where: b.stream, note: b.reason, at: day(b.at) })),
    ...d.stream_timeouts.map((t) => ({ key: `st-${t.stream}`, tone: 'plain' as const, what: 'stream timeout', where: t.stream, note: t.reason, at: `until ${when(t.until)}` })),
    ...d.janny_on.map((s) => ({ key: `j-${s}`, tone: 'green' as const, what: 'stream janny', where: s, note: '', at: '' }))
  ];
  return (
    <Section id="moderation" heading="bans, timeouts, roles" count={rows.length}>
      {rows.length ? (
        <ul className="flex flex-col gap-2">
          {rows.map((r) => (
            <li key={r.key} className="flex flex-wrap items-center gap-2 text-sm">
              <Chip tone={r.tone}>{r.what}</Chip>
              <span className="font-semibold">{r.where}</span>
              {r.note && <span className="text-textSecondary">{r.note}</span>}
              {r.at && <span className="ml-auto text-xs text-textTertiary">{r.at}</span>}
            </li>
          ))}
        </ul>
      ) : (
        <None>clean record</None>
      )}
    </Section>
  );
}

function Stream({ d }: { d: UserDetail }) {
  const s = d.stream;
  return (
    <Section id="stream" heading="stream">
      <dl className="grid grid-cols-2 gap-x-6 gap-y-2">
        <Field label="now">{s.live ? 'live' : 'offline'}</Field>
        <Field label="streams">{s.sessions}</Field>
        <Field label="last started">{when(s.last_started)}</Field>
        <Field label="peak viewers">{s.peak_viewers}</Field>
        <Field label="outside chat">{d.user.external_chat}</Field>
        <Field label="went offline">{when(d.user.offline_at)}</Field>
      </dl>
      {s.destinations.length > 0 && (
        <ul className="flex flex-wrap gap-1">
          {s.destinations.map((x) => (
            <li key={`${x.platform}-${x.name}`}>
              <Chip tone={x.enabled ? 'blue' : 'plain'}>
                {x.platform}
                {x.name ? ` · ${x.name}` : ''}
              </Chip>
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}
