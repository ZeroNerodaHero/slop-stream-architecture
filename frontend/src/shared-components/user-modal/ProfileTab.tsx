import { RiCameraLine, RiCheckboxBlankCircleLine, RiEyeOffLine, RiIndeterminateCircleLine, RiTimeLine } from '@remixicon/react';
import { useAtomValue } from 'jotai';
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';

import {
  clearRenameStatus,
  hasPasswordAtom,
  loadOAuthProviders,
  meAtom,
  oauthProvidersAtom,
  oauthVerifiedAtom,
  openAuthDialog,
  RENAME_DAYS,
  renameDaysLeftAtom,
  renameBusyAtom,
  renameMe,
  renameStatusAtom
} from '@/infra/atoms/auth-atoms';
import { chars, nickAtom, setNick } from '@/infra/atoms/chat-atoms';
import { type PresenceChoice, presenceChoiceAtom, presenceChoiceNoteAtom, setPresenceChoice } from '@/infra/atoms/presence-atoms';
import { loadGroups, myBadgesAtom } from '@/infra/atoms/groups-atoms';
import {
  canEditProfileAtom,
  identityChanged,
  loadMyProfile,
  myAvatarVersionAtom,
  myCustomAvatarAtom,
  myNameAtom,
  profileAvatarStatusAtom,
  profileBioAtom,
  profileBioSavedAtom,
  profileBioStatusAtom,
  saveMyBio,
  whyNotEditAtom
} from '@/infra/atoms/profile-atoms';
import { closeUserModal, pickTab } from '@/infra/atoms/user-modal-atoms';
import { groupWords } from '@/infra/api';
import { cleanName, isValidName } from '@/infra/names';
import { store } from '@/infra/store';
import { AvatarDialog } from '@/shared-components/AvatarDialog';
import { Badge } from '@/shared-components/Badge';
import { Button } from '@/shared-components/Button';
import { Face } from '@/shared-components/Face';
import { OAuthMark } from '@/shared-components/OAuthMark';
import { INPUT } from '@/shared-components/input';
import { Block, OptionCard, PasswordInput, SavedNote, SECTION_TITLE, Status } from '@/shared-components/user-modal/parts';
import { Tooltip } from '@/shared-components/Tooltip';
import { cn } from '@/utils/cn';

const BIO_INLINE = new Set(['saving', 'saved', 'cleared']);
const NAME_MAX = 32;

function Rename({ me }: { me: string }) {
  const busy = useAtomValue(renameBusyAtom);
  const status = useAtomValue(renameStatusAtom);
  const left = useAtomValue(renameDaysLeftAtom);
  const hasPassword = useAtomValue(hasPasswordAtom);
  const [next, setNext] = useState(me);
  const [password, setPassword] = useState('');

  useEffect(() => {
    clearRenameStatus();
  }, []);

  const wanted = cleanName(next);
  const locked = left !== null;
  const bad = /[^a-z0-9_-]/.test(wanted);
  const changed = !locked && !bad && isValidName(wanted) && wanted !== me;
  const ready = changed && !busy && (!hasPassword || password.length >= 8);
  const cooldown =
    left === null ? `${RENAME_DAYS} day cooldown on name changes` : `${RENAME_DAYS} day cooldown on name changes, ${left} ${left === 1 ? 'day' : 'days'} left`;
  const error = bad ? 'only a-z 0-9 _ -' : status;

  function reset() {
    setNext(me);
    setPassword('');
    clearRenameStatus();
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!ready) return;
    if (await renameMe(wanted, password)) identityChanged('login');
  }

  return (
    <section className="py-4 first:pt-0 last:pb-0">
      <div className="mb-2 flex items-center gap-1.5">
        <h3 className={SECTION_TITLE}>username</h3>
        <span aria-hidden className="text-xs font-semibold text-textTertiary">
          ·
        </span>
        <Tooltip content={cooldown}>
          <span
            id="profile-rename-cooldown"
            role="img"
            aria-label={cooldown}
            tabIndex={0}
            className="inline-flex items-center gap-1 text-xs font-semibold tabular-nums text-textTertiary hover:text-textPrimary focus-visible:text-textPrimary"
          >
            {left ?? RENAME_DAYS}
            <RiTimeLine aria-hidden size={14} />
          </span>
        </Tooltip>
        {error && (
          <span id="profile-rename-error" aria-live="polite" className="min-w-0 truncate text-xs text-decrease">
            {error}
          </span>
        )}
      </div>
      <form onSubmit={(e) => void submit(e)}>
        <input type="text" name="username" value={me} autoComplete="username" readOnly tabIndex={-1} aria-hidden className="sr-only" />
        <div className="flex flex-wrap gap-1.5">
          <div className="relative min-w-0 flex-1 basis-40">
            <input
              id="profile-new-name"
              value={locked ? me : next}
              disabled={locked}
              onChange={(e) => {
                setNext(e.target.value);
                if (status) clearRenameStatus();
              }}
              aria-label="name"
              aria-invalid={bad || undefined}
              placeholder="name"
              maxLength={NAME_MAX}
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              className={cn(INPUT, 'pr-14', bad && 'border-decrease focus:border-decrease')}
            />
            <span
              id="profile-new-name-count"
              aria-hidden
              className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-xs tabular-nums text-textTertiary"
            >
              {`${(locked ? me : next).length}/${NAME_MAX}`}
            </span>
          </div>
          {changed && (
            <>
              {hasPassword && (
                <PasswordInput
                  id="profile-rename-password"
                  value={password}
                  onChange={(v) => {
                    setPassword(v);
                    if (status) clearRenameStatus();
                  }}
                  autoComplete="current-password"
                  placeholder="password"
                  label="your password"
                  className="min-w-0 flex-1 basis-40"
                />
              )}
              <Button id="profile-rename" type="submit" size="sm" variant="outline" disabled={!ready}>
                rename
              </Button>
              <Button id="profile-rename-cancel" size="sm" variant="outline" onClick={reset}>
                cancel
              </Button>
            </>
          )}
        </div>
      </form>
    </section>
  );
}

const MAX_BIO_CHARS = 200;

const PRESENCE_OPTIONS: readonly { choice: PresenceChoice; label: string; icon: ReactNode }[] = [
  {
    choice: 'online',
    label: 'online',
    icon: <RiCheckboxBlankCircleLine aria-hidden size={28} className="text-increase" />
  },
  {
    choice: 'dnd',
    label: 'do not disturb',
    icon: <RiIndeterminateCircleLine aria-hidden size={28} className="text-decrease" />
  },
  {
    choice: 'invisible',
    label: 'appear offline',
    icon: <RiEyeOffLine aria-hidden size={28} className="text-textTertiary" />
  }
];

export function ProfileTab() {
  const me = useAtomValue(meAtom);
  const oauthVerified = useAtomValue(oauthVerifiedAtom);
  const oauthProviders = useAtomValue(oauthProvidersAtom);
  useEffect(() => {
    if (me) void loadOAuthProviders();
  }, [me]);
  const nick = useAtomValue(nickAtom);
  const name = useAtomValue(myNameAtom);
  const avatar = useAtomValue(myAvatarVersionAtom);
  const customAvatar = useAtomValue(myCustomAvatarAtom);
  const avatarStatus = useAtomValue(profileAvatarStatusAtom);
  const bio = useAtomValue(profileBioAtom);
  const bioStatus = useAtomValue(profileBioStatusAtom);
  const bioSaved = useAtomValue(profileBioSavedAtom);
  const canEdit = useAtomValue(canEditProfileAtom);
  const whyNot = useAtomValue(whyNotEditAtom);
  const badges = useAtomValue(myBadgesAtom);
  const choice = useAtomValue(presenceChoiceAtom);
  const presenceNote = useAtomValue(presenceChoiceNoteAtom);
  const nickAtFocus = useRef('');
  const [picking, setPicking] = useState(false);

  useEffect(() => {
    void loadMyProfile();
    if (me) void loadGroups();
  }, []);

  const left = MAX_BIO_CHARS - chars(bio.trim());
  const named = isValidName(name);

  function commitNick() {
    if (store.get(nickAtom) !== nickAtFocus.current) identityChanged('nick');
  }

  return (
    <div className="divide-y divide-primaryStroke">
      <section className="flex flex-wrap items-center gap-3 pb-4">
        {canEdit ? (
          <button
            id="profile-avatar-open"
            type="button"
            aria-label="change picture"
            aria-haspopup="dialog"
            onClick={() => setPicking(true)}
            className="group/avatar relative flex shrink-0 rounded-avatar transition-transform duration-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primaryBlue active:scale-[0.97] motion-reduce:active:scale-100"
          >
            <Face name={name} version={avatar} className="h-14 w-14 text-2xl" />
            <span aria-hidden className="absolute inset-0 overflow-hidden rounded-avatar">
              <span className="absolute inset-0 flex items-center justify-center rounded-avatar bg-black/50 text-white opacity-0 transition-opacity duration-150 group-hover/avatar:opacity-100 group-focus-visible/avatar:opacity-100 [@media(hover:none)]:hidden">
                <RiCameraLine size={12} />
              </span>
              <span className="absolute bottom-[calc(var(--r-avatar)*0.293)] right-[calc(var(--r-avatar)*0.293)] flex h-5 w-5 items-center justify-center rounded-avatar bg-black/70 text-white group-hover/avatar:opacity-0">
                <RiCameraLine size={12} />
              </span>
            </span>
          </button>
        ) : (
          <div className="flex shrink-0">
            <Face name={name} version={avatar} className="h-14 w-14 text-2xl" />
          </div>
        )}
        {picking && <AvatarDialog name={name} version={avatar} custom={customAvatar} onClose={() => setPicking(false)} />}
        <div className="min-w-0 flex-1">
          <p className="flex items-center gap-1.5 font-semibold leading-tight">
            <span className={cn('truncate', !name && 'font-normal text-textTertiary')}>{me ?? (nick || 'pick a name')}</span>
            {me ? (
              <Tooltip content="logged in: this name is yours">
                <span role="img" aria-label="logged in" className="shrink-0 text-increase">
                  ✓
                </span>
              </Tooltip>
            ) : (
              <span className="shrink-0 rounded-control border border-primaryStroke px-1.5 text-xs font-semibold uppercase leading-5 tracking-wider text-textTertiary">
                guest
              </span>
            )}
            {me && oauthVerified && <OAuthMark id="profile-oauth-verified" size={14} />}
            {me &&
              badges.map((group) => {
                const words = groupWords(group);
                return (
                  <Tooltip key={group.name} content={`${words.title}${words.tag ? ` #${words.tag}` : ''}: change it in groups`}>
                    <button type="button" onClick={() => pickTab('groups')} className="shrink-0">
                      <Badge group={group} />
                    </button>
                  </Tooltip>
                );
              })}
          </p>
          {named && (
            <Link id="profile-your-page" to={`/watch/${name}`} onClick={closeUserModal} className="text-sm text-primaryBlue underline-offset-2 hover:underline">
              /watch/{name}
            </Link>
          )}
          <Status id="profile-avatar-status" text={avatarStatus || (canEdit ? '' : whyNot)} quiet />
        </div>
        {me && !oauthVerified && !!oauthProviders?.length && (
          <div className="flex flex-wrap gap-1.5">
            <Button id="profile-get-verified" size="sm" variant="outline" onClick={() => pickTab('security')}>
              get verified
            </Button>
          </div>
        )}
      </section>

      <Block title="presence" tip="live shows streaming, whatever you pick">
        <fieldset disabled={!canEdit} className="relative m-0 border-0 p-0 disabled:opacity-60">
          <legend className="sr-only">presence</legend>
          <div role="presentation" className="grid grid-cols-3 gap-2">
            {PRESENCE_OPTIONS.map(({ choice: c, label, icon }) => (
              <OptionCard
                key={c}
                id={`presence-${c}`}
                name="presence"
                checked={c === choice}
                onChange={() => void setPresenceChoice(name, c)}
                picture={icon}
                label={label}
                stacked
              />
            ))}
          </div>
        </fieldset>
        <Status id="presence-note" text={presenceNote || (canEdit ? '' : whyNot)} quiet />
      </Block>

      {me ? (
        <Rename key={me} me={me} />
      ) : (
        <Block title="username">
          <div className="flex flex-wrap gap-1.5">
            <input
              id="profile-name"
              value={nick}
              onChange={(e) => setNick(e.target.value)}
              onFocus={(e) => {
                nickAtFocus.current = e.currentTarget.value;
              }}
              onBlur={commitNick}
              onKeyDown={(e) => {
                if (e.key === 'Enter') e.currentTarget.blur();
              }}
              aria-label="name"
              placeholder="name"
              maxLength={24}
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              aria-describedby="profile-name-hint"
              className={cn(INPUT, 'min-w-0 flex-1 basis-40')}
            />
            <Button id="profile-sign-up" size="sm" variant="outline" onClick={() => openAuthDialog('login')}>
              sign up
            </Button>
          </div>
          <p id="profile-name-hint" className="mt-1 text-xs text-textTertiary">
            a-z 0-9 _ - · 24 max{nick && name !== nick ? ` · saved as ${name}` : ''}
          </p>
        </Block>
      )}

      <Block title="status" note={<SavedNote id="profile-bio-saved" n={bioSaved.n} word={bioSaved.word} />}>
        <div className="flex gap-1.5">
          <input
            id="profile-bio"
            value={bio}
            onChange={(e) => {
              store.set(profileBioAtom, e.target.value);
              if (store.get(profileBioStatusAtom)) store.set(profileBioStatusAtom, '');
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void saveMyBio();
            }}
            aria-label="status"
            placeholder="status"
            maxLength={MAX_BIO_CHARS}
            disabled={!canEdit}
            autoComplete="off"
            aria-describedby="profile-bio-count"
            className={cn(INPUT, 'min-w-0 flex-1')}
          />
          <span id="profile-bio-count" className={cn('self-center text-xs tabular-nums text-textTertiary', left < 20 && 'text-decrease')}>
            {left}
          </span>
          <Button id="profile-save-bio" size="sm" variant="outline" disabled={!canEdit} onClick={() => void saveMyBio()}>
            save
          </Button>
        </div>
        <Status id="profile-bio-status" text={BIO_INLINE.has(bioStatus) ? '' : bioStatus || (canEdit ? '' : whyNot)} quiet />
      </Block>
    </div>
  );
}
