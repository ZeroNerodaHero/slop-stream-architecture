import { RiArrowGoBackLine, RiExternalLinkLine } from '@remixicon/react';
import { type ReactNode, useCallback, useEffect, useState } from 'react';

import { ApiError, type AuditLine, avatarUrl, getUser, groupIconUrl, MAIN_SITE, type Membership, type Person, setGroupsCap, type UserDetail } from './api';
import { cn } from './cn';
import { groupPath, linkClick, userPath } from './nav';
import { CopyId } from './Search';
import { Button, buttonClass, Chip, Confirm, Face, GroupIcon, Tooltip } from './ui';

function when(at: string | null): string {
  if (!at) return 'never';
  return new Date(at).toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

function day(at: string | null): string {
  if (!at) return 'unknown';
  return new Date(at).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

function Section({ id, heading, count, action, children, className }: { id: string; heading: string; count?: number; action?: ReactNode; children: ReactNode; className?: string }) {
  const title = (
    <h2 id={`${id}-title`} className={cn('flex items-center gap-2 text-sm font-semibold text-textPrimary', action && 'flex-1')}>
      {heading}
      {count !== undefined && <span className="tabular-nums text-textTertiary">{count}</span>}
    </h2>
  );
  return (
    <section id={id} aria-labelledby={`${id}-title`} className={cn('flex flex-col gap-3 rounded-panel border border-primaryStroke bg-backgroundSecondary p-4', className)}>
      {action ? (
        <div className="flex items-center gap-2">
          {title}
          {action}
        </div>
      ) : (
        title
      )}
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

export function UserPage({ id, onRefused }: { id: string; onRefused: () => void }) {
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
    <div className="flex flex-col gap-4">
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
      {detail && <Detail d={detail} onChanged={load} />}
    </div>
  );
}

function Detail({ d, onChanged }: { d: UserDetail; onChanged: () => void }) {
  const u = d.user;
  const display = d.oauth.find((o) => o.display_name)?.display_name ?? null;
  return (
    <div id="user" className="flex flex-col gap-4">
      <section aria-label="profile" className="flex flex-col gap-4 rounded-panel border border-primaryStroke bg-backgroundSecondary p-4 md:flex-row md:items-start">
        <Face name={u.name} src={avatarUrl(u.name, u.avatar)} size={72} />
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
            <PrimaryBadge d={d} />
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
          <Field label="followers">
            {d.counts.followers} · follows {d.counts.following}
          </Field>
          <GroupsTile d={d} onChanged={onChanged} />
        </dl>
      </section>

      <div className="grid gap-4 md:grid-cols-2">
        <Groups d={d} />
        <ModOf d={d} />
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
                <li key={`${a.at}-${a.action}-${a.group ?? ''}`} className="flex flex-wrap items-center gap-2 text-sm">
                  <AuditWhat a={a} />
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

function capWords(n: number | null | undefined): string {
  return n == null ? 'default' : String(n);
}

function AuditWhat({ a }: { a: AuditLine }) {
  if (a.action === 'groups_cap.refused') {
    return (
      <>
        <Chip tone="red">refused</Chip>
        <span className="text-textSecondary">
          {capWords(a.from)} to {capWords(a.to)}
        </span>
      </>
    );
  }
  if (a.action === 'groups_cap.set') {
    return (
      <>
        <Chip tone="blue">group cap</Chip>
        <span className="text-textSecondary">
          {capWords(a.from)} to {capWords(a.to)}
        </span>
      </>
    );
  }
  const role = a.role ?? '';
  return (
    <>
      <Chip tone={a.action === 'group.add' ? 'green' : 'red'}>{a.action === 'group.add' ? 'added' : 'removed'}</Chip>
      <span className="font-semibold">{a.group}</span>
      <span className="text-textSecondary">as {role.length > 12 ? 'role' : role}</span>
    </>
  );
}

function PrimaryBadge({ d }: { d: UserDetail }) {
  if (!d.primary) return null;
  const g = d.groups.find((m) => m.primary);
  const path = groupPath(d.primary);
  return (
    <a
      id="primary-group"
      href={path}
      onClick={linkClick(path)}
      className="inline-flex h-6 max-w-full items-center gap-1.5 rounded-control border border-primaryBlue/50 pl-0.5 pr-2 text-xs font-semibold text-primaryBlue transition-[color,background-color,border-color] duration-100 hover:border-primaryBlue hover:bg-backgroundTertiary focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primaryBlue"
    >
      {g && <GroupIcon badge={g.badge} color={g.color} src={groupIconUrl(g.name, g.icon)} size={18} />}
      <span className="min-w-0 truncate">primary {d.primary}</span>
    </a>
  );
}

function GroupLine({ g }: { g: Membership }) {
  return (
    <li data-group={g.name} className="flex flex-wrap items-center gap-2 border-b border-primaryStroke pb-2 last:border-b-0 last:pb-0">
      <GroupIcon badge={g.badge} color={g.color} src={groupIconUrl(g.name, g.icon)} size={32} />
      <span className="min-w-0 flex-1">
        <a href={groupPath(g.name)} onClick={linkClick(groupPath(g.name))} className="group-link block truncate text-sm font-semibold hover:text-primaryBlue">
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
    </li>
  );
}

const CAP_FIELD =
  'h-11 w-16 rounded-control border border-primaryStroke bg-backgroundSecondary px-2 text-sm tabular-nums text-textPrimary placeholder:text-textTertiary focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primaryBlue md:h-8';

function GroupsTile({ d, onChanged }: { d: UserDetail; onChanged: () => void }) {
  const current = d.user.groups_cap;
  const fallback = d.groups_cap_default;
  const now = current ?? fallback;
  const [text, setText] = useState(String(now));
  const [ask, setAsk] = useState<number | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setText(String(current ?? fallback));
    setAsk(undefined);
  }, [current, fallback]);

  const wanted = Number(text);
  const valid = /^\d+$/.test(text.trim()) && wanted >= 1 && wanted <= 100;
  const changed = valid && wanted !== now;

  const save = (cap: number | null) => {
    setBusy(true);
    setError(null);
    setGroupsCap(d.user.id, cap)
      .then(() => {
        setAsk(undefined);
        onChanged();
      })
      .catch((err: unknown) => setError(err instanceof ApiError ? err.message : 'could not save'))
      .finally(() => setBusy(false));
  };

  const cancel = () => {
    setAsk(undefined);
    setError(null);
  };

  const words = ask === null ? `reset group cap ${now} → ${fallback} for ${d.user.name}` : `set group cap ${now} → ${ask ?? now} for ${d.user.name}`;

  return (
    <div id="group-cap" className="col-span-2 flex min-w-0 flex-col gap-1 border-t border-primaryStroke pt-2">
      <dt className="text-xs font-semibold text-textTertiary">owned groups</dt>
      <dd className="flex min-w-0 flex-wrap items-center gap-2 text-sm text-textPrimary">
        <span id="group-cap-now" className="tabular-nums">
          {d.owned_groups}
        </span>
        <span aria-hidden className="text-textTertiary">
          /
        </span>
        <label htmlFor="group-cap-input" className="sr-only">
          group cap
        </label>
        <input
          id="group-cap-input"
          type="number"
          inputMode="numeric"
          min={1}
          max={100}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && changed && !busy) setAsk(wanted);
          }}
          aria-invalid={!valid || undefined}
          className={CAP_FIELD}
        />
        <Button id="group-cap-save" variant="primary" disabled={!changed || busy} onClick={() => setAsk(wanted)}>
          save
        </Button>
        <Chip tone={current == null ? 'plain' : 'blue'}>{current == null ? 'default' : 'custom'}</Chip>
        {current != null && (
          <Tooltip content={`reset to default ${fallback}`}>
            <button
              id="group-cap-reset"
              type="button"
              aria-label={`reset to default ${fallback}`}
              disabled={busy}
              onClick={() => setAsk(null)}
              className={cn(buttonClass('secondary', 'sm'), 'w-8 px-0 max-md:w-11')}
            >
              <RiArrowGoBackLine aria-hidden size={14} />
            </button>
          </Tooltip>
        )}
      </dd>
      <Confirm id="group-cap-ask" open={ask !== undefined} text={words} error={error} busy={busy} onConfirm={() => save(ask ?? null)} onCancel={cancel} />
    </div>
  );
}

function Groups({ d }: { d: UserDetail }) {
  const [owned, setOwned] = useState(false);
  const mine = d.groups.filter((g) => g.owner);
  const shown = owned ? mine : d.groups;
  const filter = (
    <button
      id="groups-owner-filter"
      type="button"
      aria-pressed={owned}
      onClick={() => setOwned((v) => !v)}
      className={cn(
        'inline-flex h-9 shrink-0 items-center gap-1.5 rounded-control border px-2 text-xs font-semibold transition-[color,background-color,border-color,transform] duration-100 active:scale-[0.97] motion-reduce:active:scale-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primaryBlue md:h-6',
        owned ? 'border-primaryBlue bg-primaryBlue text-background hover:border-primaryBlueHover hover:bg-primaryBlueHover' : 'border-primaryStroke text-textSecondary hover:border-secondaryStroke hover:text-textPrimary'
      )}
    >
      is owner
      <span className="tabular-nums">{mine.length}</span>
    </button>
  );
  return (
    <Section id="groups" heading="groups" count={d.groups.length} action={d.groups.length ? filter : undefined}>
      {shown.length ? (
        <ul className="flex flex-col gap-2">
          {shown.map((g) => (
            <GroupLine key={g.name} g={g} />
          ))}
        </ul>
      ) : (
        <None>{owned ? 'owns no groups' : 'in no groups'}</None>
      )}
    </Section>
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
            <Face name={p.name} src={avatarUrl(p.name, p.avatar)} size={28} />
            <span className="min-w-0 flex-1 truncate font-semibold">{p.name}</span>
          </a>
        </li>
      ))}
    </ul>
  );
}

function ModOf({ d }: { d: UserDetail }) {
  return (
    <Section id="mod-of" heading="mod of" count={d.mod_of.length}>
      <People id="mod-of-list" people={d.mod_of} empty="not a mod anywhere" />
    </Section>
  );
}

function Moderation({ d }: { d: UserDetail }) {
  const rows: { key: string; tone: 'red' | 'plain' | 'green'; what: string; where: string; note: string; at: string }[] = [
    ...d.bans.map((b) => ({ key: `b-${b.group}`, tone: 'red' as const, what: 'banned', where: b.group, note: b.reason, at: `${day(b.at)}${b.by ? ` by ${b.by}` : ''}` })),
    ...d.timeouts.map((t) => ({ key: `t-${t.group}`, tone: 'plain' as const, what: 'timed out', where: t.group, note: t.reason, at: `until ${when(t.until)}` })),
    ...d.stream_bans.map((b) => ({ key: `sb-${b.stream}`, tone: 'red' as const, what: 'stream ban', where: b.stream, note: b.reason, at: day(b.at) })),
    ...d.stream_timeouts.map((t) => ({ key: `st-${t.stream}`, tone: 'plain' as const, what: 'stream timeout', where: t.stream, note: t.reason, at: `until ${when(t.until)}` })),
    ...d.mod_of.map((m) => ({ key: `j-${m.id}`, tone: 'green' as const, what: 'stream janny', where: m.name, note: '', at: '' }))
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
