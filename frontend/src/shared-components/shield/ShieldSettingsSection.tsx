import { RiKey2Line, RiLockLine, RiRestartLine } from '@remixicon/react';
import { useAtomValue } from 'jotai';
import { type FormEvent, lazy, Suspense, useEffect, useState } from 'react';

import {
  addShieldPasskey,
  hasLinkCopy,
  loadShield,
  lockShield,
  type LoginAdd,
  type PasskeyUnlock,
  removeShieldPasskey,
  renameShieldPasskey,
  setLinkPhones,
  shieldBusyAtom,
  shieldCanLinkAtom,
  shieldErrorAtom,
  shieldStorageAtom,
  turnOffShield,
  upgradeForLogin
} from '@/infra/atoms/shield-atoms';
import { loadDms, shieldedDmsAtom, turnOffChatShield } from '@/infra/atoms/dm-atoms';
import { setShieldPreviews, shieldPreviewsAtom } from '@/infra/atoms/settings-atoms';
import {
  loadLoginPasskeys,
  loadShieldPasskeys,
  loginPasskeysAtom,
  openShieldSetup,
  openWordsSheet,
  passkeyLoginOnAtom,
  shieldConfigAtom,
  shieldDmsAtom,
  shieldLinkOnAtom,
  shieldMeAtom,
  shieldOfferAtom,
  shieldPasskeysAtom,
  shieldPasskeysOnAtom,
  shieldStateAtom,
  shieldUnlockOnAtom
} from '@/infra/atoms/shield-state';
import type { ShieldPasskey } from '@/infra/api';
import { dismissNudge, nudgeDue, PASSKEY_WORDS, type PrfSupport, prfSupport } from '@/infra/shield/passkey';
import { store } from '@/infra/store';
import { Button } from '@/shared-components/Button';
import { ConfirmDialog } from '@/shared-components/ConfirmDialog';
import { Face } from '@/shared-components/Face';
import { INPUT } from '@/shared-components/input';
import { TextNotice } from '@/shared-components/NoticeDialog';
import { PasskeyNotice } from '@/shared-components/shield/PasskeyNotice';
import { PasskeyUnsupported } from '@/shared-components/shield/PasskeyUnsupported';
import { Block, Checkbox, Status } from '@/shared-components/user-modal/parts';
import { cn } from '@/utils/cn';

const LinkGiver = lazy(() => import('@/shared-components/shield/LinkGiver').then((m) => ({ default: m.LinkGiver })));

const ROW = 'flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 py-1.5';

const passkeyWords = (result: PasskeyUnlock | null): string => (result && result !== 'ok' ? PASSKEY_WORDS[result] : '');

function usePrfSupport(on: boolean): PrfSupport | null {
  const [support, setSupport] = useState<PrfSupport | null>(null);
  useEffect(() => {
    let live = true;
    if (on) void prfSupport().then((s) => live && setSupport(s));
    return () => {
      live = false;
    };
  }, [on]);
  return on ? support : 'no';
}

export function ShieldSettingsSection() {
  const state = useAtomValue(shieldStateAtom);
  const unlockOn = useAtomValue(shieldUnlockOnAtom);
  const passkeysOn = useAtomValue(shieldPasskeysOnAtom);
  const offer = useAtomValue(shieldOfferAtom);
  const support = usePrfSupport(passkeysOn);
  const dmsOn = useAtomValue(shieldDmsAtom);

  useEffect(() => {
    void loadShield();
  }, []);

  useEffect(() => {
    if (passkeysOn && state === 'ready') void loadShieldPasskeys();
  }, [passkeysOn, state]);

  if (state === 'hidden') return null;

  const offering = offer !== null && state === 'ready' && unlockOn && passkeysOn && support === 'maybe';

  return (
    <>
      <Block
        id="shield-settings"
        title="private messages"
        inline={state === 'off' || state === 'unsupported' || state === 'locked' || offering}
        tip={
          offering
            ? 'unlock with face id or fingerprint next time'
            : unlockOn
              ? 'unlock with a passkey, recovery kit as backup'
              : 'your 12 words unlock private messages'
        }
      >
        {state === 'unsupported' && <p className="text-sm text-textSecondary">this browser can&apos;t do private messages</p>}
        {state === 'off' && (
          <Button id="shield-setup" size="sm" variant="primary" onClick={() => openShieldSetup()}>
            set up
          </Button>
        )}
        {state === 'locked' && <Locked lost={unlockOn ? 'lost my recovery kit' : 'lost my words'} short={unlockOn ? 'lost my kit' : 'lost words'} />}
        {offering && <Offer phrase={offer} onDone={() => store.set(shieldOfferAtom, null)} />}
        {state === 'ready' && !offering && <Ready support={support} />}
      </Block>
      {state === 'ready' && dmsOn && <ShieldedChats />}
    </>
  );
}

function ShieldedChats() {
  const chats = useAtomValue(shieldedDmsAtom);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    void loadDms();
  }, []);

  return (
    <Block id="shield-chats" title="shielded chats" count={chats.length > 0 ? chats.length : undefined} inline>
      {chats.length > 0 ? (
        <Button id="shield-chats-view" size="sm" aria-haspopup="dialog" onClick={() => setOpen(true)}>
          view
        </Button>
      ) : (
        <span id="shield-chats-none" className="text-sm text-textTertiary">
          none
        </span>
      )}
      {open && chats.length > 0 && <ShieldedChatsDialog onClose={() => setOpen(false)} />}
    </Block>
  );
}

function ShieldedChatsDialog({ onClose }: { onClose: () => void }) {
  const chats = useAtomValue(shieldedDmsAtom);
  const [sure, setSure] = useState<string | null>(null);
  return (
    <ConfirmDialog id="shield-chats-list" title="shielded chats" closable stayOpen yes="done" yesVariant="secondary" no={null} onYes={onClose} onNo={onClose}>
      <ul id="shield-chats-rows" className="flex max-h-[min(360px,50vh)] flex-col overflow-y-auto">
        {chats.map((d) => (
          <li key={d.name} id={`shield-chat-${d.name}`} className="flex items-center justify-between gap-3 py-1.5">
            <span className="flex min-w-0 items-center gap-2 text-sm font-semibold text-textPrimary">
              <Face name={d.name} version={d.avatar} className="h-6 w-6 shrink-0 text-xs" />
              <span className="truncate">{d.name}</span>
            </span>
            <Button id={`shield-chat-off-${d.name}`} size="sm" variant="outline-danger" className="shrink-0" onClick={() => setSure(d.name)}>
              turn off
            </Button>
          </li>
        ))}
      </ul>
      {sure !== null && (
        <TurnOffChat
          name={sure}
          onDone={(off) => {
            setSure(null);
            if (off && chats.length <= 1) onClose();
          }}
        />
      )}
    </ConfirmDialog>
  );
}

const TURN_OFF_LINE = "new messages won't be encrypted";

function TurnOffChat({ name, onDone }: { name: string; onDone: (off: boolean) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function turnOff() {
    setBusy(true);
    const failed = await turnOffChatShield(name);
    setBusy(false);
    if (failed) setError(failed);
    else onDone(true);
  }
  return (
    <ConfirmDialog
      id="shield-chat-off-confirm"
      title="turn off shield?"
      icon={<RiLockLine aria-hidden size={20} />}
      closable
      message={error ?? TURN_OFF_LINE}
      yes="turn off"
      no="keep"
      stayOpen
      busy={busy}
      onYes={() => void turnOff()}
      onNo={() => onDone(false)}
    />
  );
}

function Offer({ phrase, onDone }: { phrase: string; onDone: () => void }) {
  const busy = useAtomValue(shieldBusyAtom);
  const [said, setSaid] = useState<PasskeyUnlock | null>(null);
  const [nope, setNope] = useState(false);
  async function turnOn() {
    setSaid(null);
    const result = await addShieldPasskey(phrase);
    if (result === 'ok') onDone();
    else if (result === 'unsupported') setNope(true);
    else setSaid(result);
  }
  const words = passkeyWords(said);
  return (
    <>
      <span className="relative flex">
        <Status id="shield-offer-status" text={words} quiet />
        <Button id="shield-offer-on" size="sm" variant="primary" disabled={busy} onClick={() => void turnOn()}>
          turn on passkey unlock
        </Button>
      </span>
      <Button id="shield-offer-later" size="sm" onClick={onDone}>
        not now
      </Button>
      {nope && <PasskeyUnsupported id="shield-passkey-unsupported" onClose={() => setNope(false)} />}
    </>
  );
}

const loadSetup = () => import('@/shared-components/shield/ShieldSetupModal');

function ResetDialog({ onClose }: { onClose: () => void }) {
  const shieldBusy = useAtomValue(shieldBusyAtom);
  const [loading, setLoading] = useState(false);
  async function reset() {
    setLoading(true);
    await loadSetup().catch(() => null);
    openShieldSetup(true);
    onClose();
  }
  return (
    <ConfirmDialog
      id="shield-reset"
      title="reset private messages"
      icon={<RiRestartLine aria-hidden size={20} />}
      closable
      message="old messages stay locked forever"
      yes="reset"
      no="keep"
      stayOpen
      busy={loading || shieldBusy}
      onYes={() => void reset()}
      onNo={onClose}
    />
  );
}

function Locked({ lost, short }: { lost: string; short: string }) {
  const [asking, setAsking] = useState(false);
  return (
    <>
      <Button id="shield-open-unlock" size="sm" variant="primary" onClick={openWordsSheet}>
        unlock
      </Button>
      <Button id="shield-lost" size="sm" variant="outline-danger" aria-label={lost} onClick={() => setAsking(true)}>
        <span className="max-md:hidden">{lost}</span>
        <span className="md:hidden">{short}</span>
      </Button>
      {asking && <ResetDialog onClose={() => setAsking(false)} />}
    </>
  );
}

function Ready({ support }: { support: PrfSupport | null }) {
  const busy = useAtomValue(shieldBusyAtom);
  const error = useAtomValue(shieldErrorAtom);
  const storage = useAtomValue(shieldStorageAtom);
  const kid = useAtomValue(shieldMeAtom)?.key?.kid ?? '';
  const unfurl = !!useAtomValue(shieldConfigAtom)?.enabled.unfurl;
  const unlockOn = useAtomValue(shieldUnlockOnAtom);
  const passkeysOn = useAtomValue(shieldPasskeysOnAtom);
  const linkOn = useAtomValue(shieldLinkOnAtom);
  const previews = useAtomValue(shieldPreviewsAtom);
  const [sure, setSure] = useState<'off' | 'new' | null>(null);

  return (
    <div className="relative flex flex-col">
      {unlockOn && passkeysOn && <Nudge support={support} />}
      <div className={ROW}>
        <p id="shield-on" className="flex flex-wrap items-baseline gap-1.5 text-sm font-semibold">
          <span className="text-increase">on · this device</span>
          <span className="font-mono text-xs text-textTertiary">{kid.slice(0, 8)}</span>
          {storage === 'basic' && <span className="text-xs text-textTertiary">basic key storage</span>}
        </p>
        <Button id="shield-lock" size="sm" disabled={busy} onClick={() => void lockShield()}>
          lock this device
        </Button>
      </div>
      {unfurl && (
        <div className={ROW}>
          <label htmlFor="shield-previews" className="text-sm font-semibold text-textPrimary">
            link previews in private chats
          </label>
          <Checkbox id="shield-previews" checked={previews} onChange={(e) => setShieldPreviews(e.target.checked)} />
        </div>
      )}
      {unlockOn && passkeysOn && <Passkeys support={support} />}
      {linkOn && (
        <Suspense fallback={null}>
          <LinkGiver />
        </Suspense>
      )}
      {unlockOn && <LinkToggle />}
      <div className={ROW}>
        <span className="text-sm font-semibold text-textPrimary">{unlockOn ? 'recovery kit' : 'your 12 words'}</span>
        <span className="flex flex-wrap gap-1.5">
          <Button id="shield-new" size="sm" variant="outline" onClick={() => setSure('new')}>
            {unlockOn ? 'make a new kit' : 'new words'}
          </Button>
          <Button id="shield-off" size="sm" variant="outline-danger" onClick={() => setSure('off')}>
            turn off
          </Button>
        </span>
      </div>
      {sure === 'new' && <ResetDialog onClose={() => setSure(null)} />}
      {sure === 'off' && (
        <ConfirmDialog
          id="shield-off-confirm"
          title="turn off private messages"
          icon={<RiLockLine aria-hidden size={20} />}
          closable
          message="old messages stay locked forever"
          yes="turn off"
          no="keep"
          stayOpen
          busy={busy}
          onYes={() => void turnOffShield().then(() => setSure(null))}
          onNo={() => setSure(null)}
        />
      )}
      <p id="shield-status" aria-live="polite" className="sr-only">
        {error}
      </p>
      {error && <TextNotice id="shield-status-dialog" text={error} onClose={() => store.set(shieldErrorAtom, '')} />}
    </div>
  );
}

function LinkToggle() {
  const on = useAtomValue(shieldCanLinkAtom);
  return (
    <div className={ROW}>
      <label htmlFor="shield-can-link" className="text-sm font-semibold text-textPrimary">
        this device can link phones
      </label>
      <Checkbox id="shield-can-link" checked={on} onChange={(e) => void setLinkPhones(e.target.checked)} />
    </div>
  );
}

function Nudge({ support }: { support: PrfSupport | null }) {
  const passkeys = useAtomValue(shieldPasskeysAtom);
  const busy = useAtomValue(shieldBusyAtom);
  const [linked, setLinked] = useState(false);
  const [gone, setGone] = useState(() => !nudgeDue());
  const [said, setSaid] = useState<PasskeyUnlock | null>(null);
  const [nope, setNope] = useState(false);

  useEffect(() => {
    let live = true;
    void hasLinkCopy().then((has) => live && setLinked(has));
    return () => {
      live = false;
    };
  }, [passkeys]);

  if (gone || support !== 'maybe' || passkeys === null || passkeys.length > 0 || !linked) return null;
  return (
    <div id="shield-nudge" className="relative mb-2 flex flex-col gap-2 rounded-card border border-primaryStroke bg-backgroundTertiary/40 p-3">
      <p className="text-sm font-semibold text-textPrimary">skip the words next time</p>
      <div className="flex flex-wrap gap-1.5">
        <Button
          id="shield-nudge-on"
          size="sm"
          variant="primary"
          disabled={busy}
          onClick={() => {
            setSaid(null);
            void addShieldPasskey().then((result) => {
              if (result === 'unsupported') setNope(true);
              else setSaid(result);
              if (result === 'ok') setGone(true);
            });
          }}
        >
          turn on passkey unlock
        </Button>
        <Button
          id="shield-nudge-later"
          size="sm"
          onClick={() => {
            dismissNudge();
            setGone(true);
          }}
        >
          not now
        </Button>
      </div>
      <Status id="shield-nudge-status" text={passkeyWords(said)} quiet />
      {nope && <PasskeyUnsupported id="shield-passkey-unsupported" onClose={() => setNope(false)} />}
    </div>
  );
}

const day = (ms: number) => new Date(ms).toLocaleDateString();

function Passkeys({ support }: { support: PrfSupport | null }) {
  const passkeys = useAtomValue(shieldPasskeysAtom);
  const busy = useAtomValue(shieldBusyAtom);
  const loginOn = useAtomValue(passkeyLoginOnAtom);
  const logins = useAtomValue(loginPasskeysAtom);
  const [said, setSaid] = useState<PasskeyUnlock | null>(null);
  const [nope, setNope] = useState(false);
  const list = passkeys ?? [];

  useEffect(() => {
    if (loginOn) void loadLoginPasskeys();
  }, [loginOn]);

  const loginOf = (p: ShieldPasskey): boolean | null => (loginOn && logins ? logins.some((l) => l.cred_hash === p.cred_hash) : null);

  return (
    <div id="shield-passkeys" className="relative flex flex-col gap-1.5 py-1.5">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5">
        <span className="text-sm font-semibold text-textPrimary">passkeys</span>
        <Button
          id="shield-passkey-add"
          size="sm"
          variant="outline"
          disabled={busy || support === null}
          onClick={() => {
            setSaid(null);
            if (support === 'no') setNope(true);
            else
              void addShieldPasskey().then((result) => {
                if (result === 'none' || result === 'unsupported') setNope(true);
                else setSaid(result);
              });
          }}
        >
          add a passkey
        </Button>
      </div>
      {list.length === 0 && <p className={cn('text-sm text-textTertiary', passkeys === null && 'invisible')}>no passkeys yet</p>}
      {list.length > 0 && (
        <ul className="flex flex-col gap-1.5">
          {list.map((p) => (
            <PasskeyRow key={p.cred_hash} passkey={p} last={list.length === 1} login={loginOf(p)} />
          ))}
        </ul>
      )}
      <Status id="shield-passkey-status" text={said === 'none' ? 'unlock again first' : passkeyWords(said)} quiet />
      {nope && <PasskeyUnsupported id="shield-passkey-unsupported" onClose={() => setNope(false)} />}
    </div>
  );
}

const upgradeWords = (result: LoginAdd): string =>
  result === 'ok' || result === 'cancelled' ? '' : result === 'login-only' ? PASSKEY_WORDS['no-prf'] : result === 'none' ? 'unlock again first' : PASSKEY_WORDS[result];

function PasskeyRow({ passkey, last, login }: { passkey: ShieldPasskey; last: boolean; login: boolean | null }) {
  const busy = useAtomValue(shieldBusyAtom);
  const [mode, setMode] = useState<'view' | 'rename' | 'remove' | 'login'>('view');
  const [label, setLabel] = useState(passkey.label);
  const [said, setSaid] = useState('');
  const id = passkey.cred_hash.slice(0, 8);

  async function upgrade() {
    const result = await upgradeForLogin(passkey);
    if (result === 'cancelled') return;
    setMode('view');
    setSaid(upgradeWords(result));
  }

  async function save(e: FormEvent) {
    e.preventDefault();
    const clean = label.trim();
    if (!clean) return;
    if (await renameShieldPasskey(passkey.cred_hash, clean)) setMode('view');
  }

  return (
    <li data-passkey={id} className="flex flex-col gap-1.5 rounded-card border border-primaryStroke px-3 py-2">
      {mode === 'rename' ? (
        <form className="flex flex-wrap gap-1.5" onSubmit={(e) => void save(e)}>
          <label htmlFor={`shield-passkey-name-${id}`} className="sr-only">
            passkey name
          </label>
          <input
            id={`shield-passkey-name-${id}`}
            value={label}
            maxLength={40}
            onChange={(e) => setLabel(e.target.value)}
            placeholder="name"
            className={cn(INPUT, 'min-w-0 flex-1 basis-40')}
          />
          <Button size="sm" variant="outline" type="submit" disabled={busy || !label.trim()}>
            save
          </Button>
          <Button size="sm" onClick={() => setMode('view')}>
            cancel
          </Button>
        </form>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
          <span className="flex min-w-0 flex-col">
            <span className="truncate text-sm font-semibold text-textPrimary">{passkey.label}</span>
            <span className="text-xs text-textTertiary">
              added {day(passkey.created_at)} · {passkey.last_used_at ? `used ${day(passkey.last_used_at)}` : 'never used'}
            </span>
          </span>
          <span className="flex flex-wrap gap-1.5">
            {login === false && (
              <Button id={`shield-passkey-login-${id}`} size="sm" variant="outline" onClick={() => setMode('login')}>
                use for login
              </Button>
            )}
            <Button size="sm" onClick={() => setMode('rename')}>
              rename
            </Button>
            <Button size="sm" variant="outline-danger" onClick={() => setMode('remove')}>
              remove
            </Button>
          </span>
        </div>
      )}
      {mode === 'remove' && (
        <ConfirmDialog
          id={`shield-passkey-remove-${id}`}
          title="remove passkey"
          icon={<RiKey2Line aria-hidden size={20} />}
          closable
          message={last ? "you'll still have this device and your kit" : 'also delete it in your password manager'}
          yes="remove"
          no="keep"
          stayOpen
          busy={busy}
          onYes={() => void removeShieldPasskey(passkey.cred_hash).then(() => setMode('view'))}
          onNo={() => setMode('view')}
        />
      )}
      {mode === 'login' && (
        <ConfirmDialog
          id={`shield-passkey-upgrade-${id}`}
          title="use for login"
          icon={<RiKey2Line aria-hidden size={20} />}
          closable
          yes="continue"
          yesVariant="primary"
          no="not now"
          stayOpen
          busy={busy}
          onYes={() => void upgrade()}
          onNo={() => setMode('view')}
        >
          <p className="text-center text-sm text-textSecondary">your device makes a new passkey</p>
        </ConfirmDialog>
      )}
      {said && <PasskeyNotice id={`shield-passkey-upgrade-said-${id}`} title="not changed" word={said} onClose={() => setSaid('')} />}
    </li>
  );
}
