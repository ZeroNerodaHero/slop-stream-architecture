import { RiExternalLinkLine } from '@remixicon/react';
import { type ReactNode, useCallback, useEffect, useState } from 'react';

import { ApiError, avatarUrl, emoteUrl, getGroup, type GroupDetail, groupIconUrl, MAIN_SITE } from './api';
import { cn } from './cn';
import { Header } from './Header';
import { linkClick, userPath } from './nav';
import { CopyId } from './Search';
import { Chip, Face, GroupIcon, Tooltip } from './ui';

function when(at: string | null): string {
  if (!at) return 'never';
  return new Date(at).toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

function day(at: string | null): string {
  if (!at) return 'unknown';
  return new Date(at).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

function ago(at: string | null): string {
  if (!at) return 'never';
  const mins = Math.max(0, Math.round((Date.now() - new Date(at).getTime()) / 60000));
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

function Section({ id, heading, count, children }: { id: string; heading: string; count?: number; children: ReactNode }) {
  return (
    <section id={id} aria-labelledby={`${id}-title`} className="flex min-w-0 flex-col gap-3 rounded-panel border border-primaryStroke bg-backgroundSecondary p-4">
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

function None({ children }: { children: ReactNode }) {
  return <p className="text-sm text-textTertiary">{children}</p>;
}

function Stat({ label, value, note }: { label: string; value: ReactNode; note?: string }) {
  return (
    <div className="stat flex min-w-0 flex-col gap-1 rounded-card border border-primaryStroke bg-backgroundSecondary p-3">
      <span className="text-xs font-semibold text-textTertiary">{label}</span>
      <span className="truncate text-xl font-semibold tabular-nums text-textPrimary">{value}</span>
      {note && <span className="truncate text-xs text-textTertiary">{note}</span>}
    </div>
  );
}

const ROW_LINK =
  'flex min-h-11 items-center gap-2 rounded-control px-2 py-1 text-sm transition-[color,background-color] duration-100 hover:bg-backgroundTertiary focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primaryBlue md:min-h-9';

export function GroupPage({ slug, name, onOut, onRefused, onBack }: { slug: string; name: string; onOut: () => void; onRefused: () => void; onBack: () => void }) {
  const [detail, setDetail] = useState<GroupDetail | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    getGroup(slug)
      .then((d) => {
        setDetail(d);
        setError(null);
      })
      .catch((err: unknown) => {
        if (err instanceof ApiError && err.status === 403) return onRefused();
        setError(err instanceof ApiError ? err.message : 'could not load this group');
      });
  }, [slug, onRefused]);

  useEffect(() => {
    setDetail(null);
    load();
  }, [load]);

  return (
    <div className="mx-auto flex min-h-dvh w-full max-w-6xl flex-col gap-4 px-4 py-4 md:px-6">
      <Header name={name} onOut={onOut} onBack={onBack} />
      {error && (
        <p id="group-error" role="alert" className="text-sm text-decrease">
          {error}
        </p>
      )}
      {!detail && !error && (
        <p id="loading" className="py-10 text-center text-sm text-textSecondary">
          loading
        </p>
      )}
      {detail && <Detail d={detail} />}
    </div>
  );
}

function Detail({ d }: { d: GroupDetail }) {
  const g = d.group;
  const c = d.counts;
  const recent = d.messages_capped ? 'last 500 per channel' : undefined;
  return (
    <div id="group" className="flex flex-col gap-4">
      <section aria-label="group" className="flex flex-col gap-4 rounded-panel border border-primaryStroke bg-backgroundSecondary p-4 md:flex-row md:items-start">
        <GroupIcon badge={g.badge} color={g.color} src={groupIconUrl(g.name, g.icon)} size={72} />
        <div className="flex min-w-0 flex-1 flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <h2 id="group-name" className="truncate text-xl font-semibold">
              {g.title || g.name}
            </h2>
            <span id="group-badge" className="inline-flex h-6 items-center rounded-control px-2 text-xs font-bold text-white" style={{ backgroundColor: g.color }}>
              {g.badge}
            </span>
            <Tooltip content="open on the site">
              <a
                href={`${MAIN_SITE}/groups/${encodeURIComponent(g.name)}`}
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
            <Chip tone={g.public ? 'green' : 'plain'}>{g.public ? 'public' : 'private'}</Chip>
            {g.adult && <Chip tone="red">adult</Chip>}
            {g.name === 'bot' && <Chip tone="blue">site bot</Chip>}
          </div>
          <span className="flex items-center gap-2">
            <code id="group-slug" className="min-w-0 truncate font-code text-xs text-textSecondary">
              {g.name}
            </code>
            <CopyId id={g.name} />
          </span>
        </div>
        <dl className="grid shrink-0 grid-cols-2 gap-x-6 gap-y-2 md:w-72">
          <Field label="made">{day(g.created_at)}</Field>
          <Field label="tag">{g.tag ?? 'none'}</Field>
          <Field label={d.owners.length > 1 ? 'owners' : 'owner'}>
            {d.owners.length ? (
              <span className="flex flex-col">
                {d.owners.map((o) => (
                  <a key={o.id} href={userPath(o.id)} onClick={linkClick(userPath(o.id))} className="owner-link truncate font-semibold hover:text-primaryBlue">
                    {o.name}
                  </a>
                ))}
              </span>
            ) : (
              'none'
            )}
          </Field>
          <Field label="tab title">{g.tab_title || 'default'}</Field>
        </dl>
      </section>

      <div id="stats" className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Stat label="members" value={c.members.toLocaleString()} note={`${c.joined_week} joined this week`} />
        <Stat label="channels" value={c.text_channels + c.voice_channels} note={`${c.text_channels} text · ${c.voice_channels} voice`} />
        <Stat label="messages 24h" value={c.messages_day.toLocaleString()} note={recent} />
        <Stat label="messages 7d" value={c.messages_week.toLocaleString()} note={recent} />
        <Stat label="posters 7d" value={c.posters_week.toLocaleString()} note={recent} />
        <Stat label="last message" value={ago(d.last_message)} note={d.last_message ? when(d.last_message) : undefined} />
        <Stat label="emotes" value={c.emotes} note={`${c.roles} roles`} />
        <Stat label="bans" value={c.bans} note={`${c.timeouts} timed out now`} />
      </div>

      <div className="grid gap-4 md:grid-cols-2">
        <Section id="members" heading="members" count={c.members}>
          <ul id="member-list" className="flex flex-col gap-1">
            {d.members.map((m) => (
              <li key={m.id}>
                <a href={userPath(m.id)} onClick={linkClick(userPath(m.id))} className={cn('member', ROW_LINK)}>
                  <Face name={m.name} src={avatarUrl(m.name, m.avatar)} />
                  <span className="min-w-0 flex-1 truncate font-semibold">{m.name}</span>
                  <span className="flex shrink-0 flex-wrap justify-end gap-1">
                    {m.owner && <Chip tone="blue">owner</Chip>}
                    {m.roles.map((r) => (
                      <span key={r.id} className="inline-flex h-6 items-center gap-1 rounded-control border border-primaryStroke px-2 text-xs font-semibold text-textSecondary">
                        <span aria-hidden className="h-2 w-2 rounded-avatar" style={{ backgroundColor: r.color }} />
                        {r.name}
                      </span>
                    ))}
                    {!m.owner && !m.roles.length && <Chip>member</Chip>}
                  </span>
                  <span className="hidden w-24 shrink-0 text-right text-xs text-textTertiary md:block">{day(m.joined_at)}</span>
                </a>
              </li>
            ))}
          </ul>
          {!d.members.length && <None>no members</None>}
          {d.members_capped && <p className="text-xs text-textTertiary">showing the first 200</p>}
        </Section>

        <div className="flex min-w-0 flex-col gap-4">
          <Section id="channels" heading="channels" count={d.channels.length}>
            {d.channels.length ? (
              <ul id="channel-list" className="flex flex-col">
                {d.channels.map((ch) => (
                  <li key={ch.name} className="channel flex min-h-9 items-center gap-2 border-b border-primaryStroke py-1.5 text-sm last:border-b-0">
                    <span className="min-w-0 flex-1 truncate font-semibold">
                      {ch.kind === 'voice' ? '' : '#'}
                      {ch.name}
                    </span>
                    <Chip tone={ch.kind === 'voice' ? 'blue' : 'plain'}>{ch.kind}</Chip>
                    {ch.kind === 'text' && <span className="w-14 text-right tabular-nums text-textSecondary">{ch.messages.toLocaleString()}</span>}
                    <span className="w-20 text-right text-xs text-textTertiary">{ch.kind === 'text' ? ago(ch.last_at) : day(ch.created_at)}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <None>no channels</None>
            )}
            {d.messages_capped && <p className="text-xs text-textTertiary">counts are the last 500 kept</p>}
          </Section>

          <Section id="roles" heading="roles" count={d.roles.length}>
            {d.roles.length ? (
              <ul id="role-list" className="flex flex-wrap gap-1">
                {d.roles.map((r) => (
                  <li key={r.id} className="inline-flex h-7 items-center gap-1.5 rounded-control border border-primaryStroke px-2 text-xs font-semibold text-textSecondary">
                    <span aria-hidden className="h-2 w-2 rounded-avatar" style={{ backgroundColor: r.color }} />
                    {r.name}
                    <span className="tabular-nums text-textTertiary">{r.members}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <None>no roles</None>
            )}
          </Section>

          <Section id="emotes" heading="emotes" count={c.emotes}>
            {d.emotes.length ? (
              <ul id="emote-list" className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                {d.emotes.map((e) => (
                  <li key={e.id} className="emote flex min-w-0 items-center gap-2 rounded-control border border-primaryStroke p-1.5">
                    <img src={emoteUrl(e.id)} alt="" width={28} height={28} loading="lazy" decoding="async" className="h-7 w-7 shrink-0 rounded-control object-cover" />
                    <span className="min-w-0 truncate font-code text-xs text-textPrimary">:{e.name}:</span>
                  </li>
                ))}
              </ul>
            ) : (
              <None>no emotes</None>
            )}
          </Section>
        </div>
      </div>
    </div>
  );
}
