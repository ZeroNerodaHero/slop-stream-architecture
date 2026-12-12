import { RiKickLine, RiLinkM, type RemixiconComponentType, RiTwitchLine, RiYoutubeLine } from '@remixicon/react';
import { useQueryClient } from '@tanstack/react-query';
import { useAtomValue } from 'jotai';
import { type FormEvent, useEffect, useLayoutEffect, useRef, useState } from 'react';

import { api, type DestinationPlatform, messageOf, type OAuthIdentities } from '@/infra/api';
import {
  changePassword,
  hasPasswordAtom,
  loadOAuthProviders,
  oauthProvidersAtom,
  oauthStartUrl,
  oauthVerifiedAtom,
  openAuthDialog,
  refreshMeInfo,
  clearPasswordStatus,
  logout,
  logoutAll,
  meAtom,
  passwordBusyAtom,
  passwordStatusAtom
} from '@/infra/atoms/auth-atoms';
import { identityChanged } from '@/infra/atoms/profile-atoms';
import { addShieldPasskey, shieldBusyAtom } from '@/infra/atoms/shield-atoms';
import { logoutCheck, logoutToastAtom, logoutWarnKindAtom, logoutWarningAtom, PASSKEY_TOAST, shieldPasskeysOnAtom } from '@/infra/atoms/shield-state';
import { PASSKEY_WORDS } from '@/infra/shield/passkey';
import { store } from '@/infra/store';
import { providerLabel, rememberReturn } from '@/infra/oauth';
import { newPasswordProblem } from '@/infra/password';
import { Button, buttonClassName } from '@/shared-components/Button';
import { DESTINATION_WORDS, DESTINATIONS_KEY, useDestinations } from '@/shared-components/live/modules/Destinations';
import { ProviderIcon, providerBrandStyle } from '@/shared-components/OAuthButtons';
import { PasskeyUnsupported } from '@/shared-components/shield/PasskeyUnsupported';
import { LoginPasskeys } from '@/shared-components/user-modal/LoginPasskeys';
import { ShieldSettingsSection } from '@/shared-components/shield/ShieldSettingsSection';
import { OAUTH_MARK_WORDS, OAuthMark } from '@/shared-components/OAuthMark';
import { Tooltip } from '@/shared-components/Tooltip';
import { BUTTON, Block, PasswordInput, Status } from '@/shared-components/user-modal/parts';
import { cn } from '@/utils/cn';

export function SecurityTab() {
  const me = useAtomValue(meAtom);
  return <div className="divide-y divide-primaryStroke">{me ? <LoggedIn me={me} /> : <LoggedOut />}</div>;
}

function LoggedOut() {
  return (
    <Block title="account">
      <Button id="sec-open-auth" variant="primary" className={BUTTON} onClick={() => openAuthDialog('login')}>
        log in or sign up
      </Button>
    </Block>
  );
}

function PasskeyLogoutWarning({ kind }: { kind: 'last' | 'note' }) {
  const busy = useAtomValue(shieldBusyAtom);
  const [said, setSaid] = useState('');
  const [nope, setNope] = useState(false);
  const out = () => {
    store.set(logoutWarningAtom, false);
    void logout().then(() => identityChanged('login'));
  };
  const add = () =>
    void addShieldPasskey().then((result) => {
      if (result === 'ok') {
        store.set(logoutWarningAtom, false);
        return;
      }
      if (result === 'unsupported') setNope(true);
      else setSaid(result === 'none' ? '' : PASSKEY_WORDS[result]);
    });
  return (
    <div id="sec-last-device" data-kind={kind} className="mb-2 flex flex-col gap-1.5">
      <p className={cn('text-sm font-semibold', kind === 'last' ? 'text-decrease' : 'text-textSecondary')}>
        {kind === 'last' ? 'last unlocked device, and no passkey' : "you'll unlock with another device or your kit"}
      </p>
      <div className="flex flex-wrap items-center gap-1.5">
        <Button id="sec-add-passkey" size="sm" variant="outline" disabled={busy} onClick={add}>
          {kind === 'last' ? 'add passkey' : 'add passkey first'}
        </Button>
        <Button id="sec-logout-anyway" size="sm" variant={kind === 'last' ? 'danger' : 'secondary'} onClick={out}>
          {kind === 'last' ? 'log out anyway' : 'log out'}
        </Button>
        {kind === 'last' && (
          <Button size="sm" onClick={() => store.set(logoutWarningAtom, false)}>
            keep
          </Button>
        )}
      </div>
      <Status id="sec-passkey-status" text={said} quiet />
      {nope && <PasskeyUnsupported id="shield-passkey-unsupported" onClose={() => setNope(false)} />}
    </div>
  );
}

function LoggedIn({ me }: { me: string }) {
  const hasPassword = useAtomValue(hasPasswordAtom);
  const oauthVerified = useAtomValue(oauthVerifiedAtom);
  const busy = useAtomValue(passwordBusyAtom);
  const status = useAtomValue(passwordStatusAtom);
  const [old, setOld] = useState('');
  const [fresh, setFresh] = useState('');
  const [sure, setSure] = useState(false);
  const warn = useAtomValue(logoutWarningAtom);
  const warnKind = useAtomValue(logoutWarnKindAtom);
  const passkeysOn = useAtomValue(shieldPasskeysOnAtom);
  const problem = fresh ? newPasswordProblem(fresh) : null;

  useEffect(() => {
    clearPasswordStatus();
  }, []);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (problem) return;
    if (await changePassword(hasPassword ? old : '', fresh)) {
      setOld('');
      setFresh('');
    }
  }

  return (
    <>
      <Block title="account" tip="a login lasts 30 days on each device">
        <p className="flex items-center gap-1.5 text-sm font-semibold">
          <span>{me}</span>
          <Tooltip content="logged in: this name is yours">
            <span role="img" aria-label="logged in" className="text-increase">
              ✓
            </span>
          </Tooltip>
          {oauthVerified && <OAuthMark id="sec-oauth-verified" size={14} />}
        </p>
      </Block>

      <Block
        title="password"
        note={<PasswordHint id="sec-new-hint" text={problem ?? `${hasPassword ? '' : 'no password yet · '}8–128 · a number and a symbol · no reset`} bad={!!problem} />}
      >
        <form onSubmit={(e) => void submit(e)}>
          <input type="text" name="username" value={me} autoComplete="username" readOnly tabIndex={-1} aria-hidden className="sr-only" />
          <div className="flex flex-wrap gap-1.5">
            {hasPassword && (
              <PasswordInput
                id="sec-old"
                value={old}
                onChange={setOld}
                autoComplete="current-password"
                placeholder="current"
                label="current password"
                className="min-w-0 flex-1 basis-40"
              />
            )}
            <PasswordInput
              id="sec-new"
              value={fresh}
              onChange={setFresh}
              autoComplete="new-password"
              minLength={8}
              placeholder="new"
              label="new password"
              describedBy="sec-new-hint"
              className="min-w-0 flex-1 basis-40"
            />
            <Button
              id="sec-change"
              type="submit"
              size="sm"
              variant="outline"
              className="max-md:min-h-10"
              disabled={busy || (hasPassword && !old) || !fresh || !!problem}
            >
              {hasPassword ? 'change' : 'set'}
            </Button>
          </div>
          <Status id="sec-status" text={status} quiet />
        </form>
      </Block>

      <LoginPasskeys />

      <LinkedLogins />

      <StreamDestinations />

      <ShieldSettingsSection />

      <Block title="sessions" inline={!warn}>
        {warn && passkeysOn && <PasskeyLogoutWarning kind={warnKind} />}
        {warn && !passkeysOn && (
          <div id="sec-last-device" className="mb-2 flex flex-wrap items-center gap-1.5">
            <p className="text-sm font-semibold text-decrease">last device. you'll need your 12 words</p>
            <Button
              id="sec-logout-anyway"
              size="sm"
              variant="danger"
              onClick={() => {
                store.set(logoutWarningAtom, false);
                void logout().then(() => identityChanged('login'));
              }}
            >
              log out anyway
            </Button>
            <Button size="sm" onClick={() => store.set(logoutWarningAtom, false)}>
              keep
            </Button>
          </div>
        )}
        <div className={cn(PILL, 'w-fit max-w-full')}>
          <button
            id="sec-logout"
            type="button"
            className={cn(SESSION_SEG, 'text-textPrimary hover:bg-backgroundTertiary')}
            onClick={() => {
              void logoutCheck().then((w) => {
                if (w === 'last' || w === 'note') {
                  store.set(logoutWarnKindAtom, w);
                  store.set(logoutWarningAtom, true);
                  return;
                }
                if (w === 'toast') store.set(logoutToastAtom, PASSKEY_TOAST);
                void logout().then(() => identityChanged('login'));
              });
            }}
          >
            log out
          </button>
          {sure ? (
            <>
              <button
                id="sec-logout-all"
                type="button"
                className={cn(SESSION_SEG, 'border-decrease bg-decrease text-white hover:opacity-90')}
                onClick={() => {
                  void logoutAll().then(() => identityChanged('login'));
                }}
              >
                sure? every device
              </button>
              <button type="button" className={cn(SESSION_SEG, 'text-textSecondary hover:bg-backgroundTertiary hover:text-textPrimary')} onClick={() => setSure(false)}>
                keep
              </button>
            </>
          ) : (
            <button id="sec-logout-all" type="button" className={cn(SESSION_SEG, 'text-decrease hover:bg-decrease/10')} onClick={() => setSure(true)}>
              log out all
            </button>
          )}
        </div>
      </Block>
    </>
  );
}

const PILL = 'flex min-w-0 items-stretch overflow-hidden rounded-control border border-primaryStroke bg-backgroundSecondary text-sm font-semibold max-md:min-h-11';
const SEGMENT = 'flex shrink-0 items-center whitespace-nowrap border-l border-primaryStroke px-3 transition-colors duration-100';
const FOCUS = 'focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primaryBlue';
const SESSION_SEG = cn(SEGMENT, FOCUS, 'py-1.5 first:border-l-0 max-md:px-2.5 active:scale-[0.97] motion-reduce:active:scale-100');
const CHIP =
  'flex min-w-0 items-center gap-2 rounded-control border border-primaryStroke bg-backgroundSecondary py-1.5 pl-1.5 pr-3 text-sm font-semibold leading-5 text-textPrimary max-md:min-h-11';
const UNLINK = 'text-textSecondary hover:border-decrease hover:bg-decrease/10 hover:text-decrease';

function PasswordHint({ id, text, bad }: { id: string; text: string; bad: boolean }) {
  const line = useRef<HTMLParagraphElement | null>(null);
  const [cut, setCut] = useState(false);

  useLayoutEffect(() => {
    const el = line.current;
    if (!el) return;
    const measure = () => setCut(el.scrollWidth > el.clientWidth);
    measure();
    const watch = new ResizeObserver(measure);
    watch.observe(el);
    return () => watch.disconnect();
  }, [text]);

  return (
    <Tooltip content={cut ? text : null} className="max-w-72 whitespace-normal">
      <p
        ref={line}
        id={id}
        tabIndex={cut ? 0 : undefined}
        className={cn('ml-auto min-w-0 truncate rounded-control text-xs', bad ? 'text-decrease' : 'text-textTertiary', FOCUS)}
      >
        {text}
      </p>
    </Tooltip>
  );
}

function LinkedPicture({ provider, src }: { provider: string; src?: string | null }) {
  const [broken, setBroken] = useState<string | null>(null);
  const box = 'flex size-5 shrink-0 items-center justify-center rounded-avatar border border-primaryStroke bg-background';
  if (!src || broken === src) {
    return (
      <span className={box}>
        <ProviderIcon provider={provider} size={14} />
      </span>
    );
  }
  return <img src={src} alt="" referrerPolicy="no-referrer" onError={() => setBroken(src)} className={`${box} object-cover`} />;
}

function LinkedLogins() {
  const providers = useAtomValue(oauthProvidersAtom);
  const [linked, setLinked] = useState<OAuthIdentities | null>(null);
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const [sure, setSure] = useState<string | null>(null);

  useEffect(() => {
    void loadOAuthProviders();
    api
      .oauthIdentities()
      .then(setLinked)
      .catch((err) => {
        setLinked(null);
        setStatus(`could not read your linked logins: ${messageOf(err)}`);
      });
  }, []);

  const mine = linked?.identities.map((i) => i.provider) ?? [];
  const shown = [...new Set([...(providers ?? []), ...mine])];
  if (!shown.length) return null;
  const lastWayIn = !!linked && !linked.has_password && mine.length <= 1;
  const verified = linked ? (linked.oauth_verified ?? mine.length > 0) : false;

  async function unlink(p: string) {
    setBusy(true);
    setStatus('');
    try {
      await api.oauthUnlink(p);
      setLinked(await api.oauthIdentities());
      setStatus(`${providerLabel(p)} unlinked`);
    } catch (err) {
      setStatus(`not unlinked: ${messageOf(err)}`);
    } finally {
      setSure(null);
      setBusy(false);
      void refreshMeInfo();
    }
  }

  return (
    <Block id="sec-linked" title="linked logins" tip="verified: the blue mark by your name">
      <div className="relative">
        <ul id="sec-verified" data-verified={verified} className="flex flex-col">
          {shown.map((p) => {
            const on = linked?.identities.find((i) => i.provider === p);
            return (
              <li
                key={p}
                id={`sec-provider-${p}`}
                data-linked={on ? 'true' : 'false'}
                className={`flex items-center justify-between gap-x-4 gap-y-1.5 py-1.5 ${on ? '' : 'flex-wrap'}`}
              >
                <span className="flex shrink-0 items-center gap-2 text-sm font-semibold">
                  <ProviderIcon provider={p} />
                  {providerLabel(p)}
                </span>
                {on ? (
                  <span className="flex min-w-0 items-center gap-1.5">
                    <span className={CHIP}>
                      <LinkedPicture provider={p} src={on.avatar} />
                      <Tooltip content={`since ${new Date(on.linked_at).toLocaleDateString()}`}>
                        <span id={`sec-linked-name-${p}`} tabIndex={0} className={`min-w-0 max-w-[180px] truncate rounded-control ${FOCUS}`}>
                          {on.name || 'linked'}
                        </span>
                      </Tooltip>
                    </span>
                    {lastWayIn ? (
                      <Tooltip content="your only login">
                        <span id={`sec-unlink-${p}-why`} tabIndex={0} aria-label="unlink: your only login" className={`flex shrink-0 rounded-control ${FOCUS}`}>
                          <Button size="sm" disabled className={`pointer-events-none ${UNLINK}`}>
                            unlink
                          </Button>
                        </span>
                      </Tooltip>
                    ) : sure === p ? (
                      <>
                        <Button id={`sec-unlink-${p}`} size="sm" variant="danger" disabled={busy} className="shrink-0" onClick={() => void unlink(p)}>
                          sure? unlink
                        </Button>
                        <Button size="sm" className="shrink-0" onClick={() => setSure(null)}>
                          keep
                        </Button>
                      </>
                    ) : (
                      <Button id={`sec-unlink-${p}`} size="sm" className={`shrink-0 ${UNLINK}`} onClick={() => setSure(p)}>
                        unlink
                      </Button>
                    )}
                  </span>
                ) : providers?.includes(p) ? (
                  <a
                    id={`sec-link-${p}`}
                    href={oauthStartUrl(p, true)}
                    onClick={() => rememberReturn(true)}
                    aria-label={`link ${providerLabel(p)}`}
                    style={providerBrandStyle(p)}
                    className={buttonClassName(
                      'primary',
                      'border-[var(--brand)] bg-[var(--brand)] text-[var(--brand-on)] hover:border-[var(--brand-hover)] hover:bg-[var(--brand-hover)]',
                      'sm'
                    )}
                  >
                    link
                  </a>
                ) : null}
              </li>
            );
          })}
        </ul>
        <p className="sr-only">{OAUTH_MARK_WORDS}</p>
      </div>
      <Status id="sec-linked-status" text={status} quiet />
    </Block>
  );
}

const DESTINATION_ICONS: Record<DestinationPlatform, RemixiconComponentType> = {
  twitch: RiTwitchLine,
  kick: RiKickLine,
  youtube: RiYoutubeLine,
  custom: RiLinkM
};

const DESTINATION_LABELS: Record<DestinationPlatform, string> = {
  twitch: 'Twitch',
  kick: 'Kick',
  youtube: 'YouTube',
  custom: DESTINATION_WORDS.custom
};

function StreamDestinations() {
  const { data } = useDestinations();
  const client = useQueryClient();
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const [sure, setSure] = useState<string | null>(null);
  if (!data?.destinations.length) return null;

  async function disconnect(id: string, name: string) {
    setBusy(true);
    setStatus('');
    try {
      await api.removeDestination(id);
      setStatus(`${name} disconnected: slop no longer holds its keys`);
      await client.invalidateQueries({ queryKey: DESTINATIONS_KEY });
    } catch (err) {
      setStatus(`not disconnected: ${messageOf(err)}`);
    } finally {
      setSure(null);
      setBusy(false);
    }
  }

  return (
    <Block id="sec-destinations" title="stream destinations">
      <ul className="flex flex-col">
        {data.destinations.map((d) => {
          const Icon = DESTINATION_ICONS[d.platform];
          const name = d.name || DESTINATION_WORDS[d.platform];
          return (
            <li key={d.id} id={`sec-destination-${d.platform}`} className="flex items-center justify-between gap-x-4 gap-y-1.5 py-1.5">
              <span className="flex shrink-0 items-center gap-2 text-sm font-semibold">
                <Icon aria-hidden size={16} />
                {DESTINATION_LABELS[d.platform]}
              </span>
              <span className={PILL}>
                <span className="flex min-w-0 items-center py-1.5 pl-3 pr-3 text-textPrimary">
                  <span className="min-w-0 max-w-[180px] truncate">{name}</span>
                </span>
                {sure === d.id ? (
                  <>
                    <button
                      id={`sec-disconnect-${d.platform}`}
                      type="button"
                      disabled={busy}
                      className={`${SEGMENT} ${FOCUS} border-decrease bg-decrease text-white hover:opacity-90 disabled:opacity-50`}
                      onClick={() => void disconnect(d.id, name)}
                    >
                      sure? disconnect
                    </button>
                    <button
                      type="button"
                      className={`${SEGMENT} ${FOCUS} text-textSecondary hover:bg-backgroundTertiary hover:text-textPrimary`}
                      onClick={() => setSure(null)}
                    >
                      keep
                    </button>
                  </>
                ) : (
                  <button
                    id={`sec-disconnect-${d.platform}`}
                    type="button"
                    className={`${SEGMENT} ${FOCUS} text-textSecondary hover:bg-decrease/10 hover:text-decrease`}
                    onClick={() => setSure(d.id)}
                  >
                    disconnect
                  </button>
                )}
              </span>
            </li>
          );
        })}
      </ul>
      <Status id="sec-destinations-status" text={status} quiet />
    </Block>
  );
}
