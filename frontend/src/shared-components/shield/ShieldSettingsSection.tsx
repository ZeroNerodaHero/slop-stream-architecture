import { useAtomValue } from 'jotai';
import { type FormEvent, lazy, Suspense, useEffect, useState } from 'react';

import {
  addShieldPasskey,
  hasLinkCopy,
  loadShield,
  lockShield,
  type PasskeyUnlock,
  removeShieldPasskey,
  renameShieldPasskey,
  setLinkPhones,
  shieldBusyAtom,
  shieldCanLinkAtom,
  shieldErrorAtom,
  shieldStorageAtom,
  turnOffShield
} from '@/infra/atoms/shield-atoms';
import { setShieldPreviews, shieldPreviewsAtom } from '@/infra/atoms/settings-atoms';
import {
  loadShieldPasskeys,
  openShieldSetup,
  openUnlockSheet,
  shieldConfigAtom,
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
import { INPUT } from '@/shared-components/input';
import { WordsUnlock } from '@/shared-components/shield/WordsUnlock';
import { Block, CHECKBOX, Status } from '@/shared-components/user-modal/parts';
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

  useEffect(() => {
    void loadShield();
  }, []);

  useEffect(() => {
    if (passkeysOn && state === 'ready') void loadShieldPasskeys();
  }, [passkeysOn, state]);

  if (state === 'hidden') return null;

  const reset = () => openShieldSetup(true);
  const offering = offer !== null && state === 'ready' && unlockOn && passkeysOn && support === 'maybe';

  return (
    <Block
      id="shield-settings"
      title="private messages"
      inline={state === 'off' || (state === 'locked' && unlockOn)}
      tip={unlockOn ? 'unlock with a passkey, recovery kit as backup' : 'your 12 words unlock private messages'}
    >
      {state === 'unsupported' && <p className="text-sm text-textSecondary">this browser can&apos;t do private messages</p>}
      {state === 'off' && (
        <Button id="shield-setup" size="sm" variant="primary" onClick={() => openShieldSetup()}>
          set up
        </Button>
      )}
      {state === 'locked' &&
        (unlockOn ? (
          <LockedSheet onReset={reset} />
        ) : (
          <WordsUnlock idPrefix="shield" hint="enter your 12 words to read" lost={{ label: 'lost my words', onReset: reset }} />
        ))}
      {offering && <Offer phrase={offer} onDone={() => store.set(shieldOfferAtom, null)} />}
      {state === 'ready' && !offering && <Ready onReset={reset} support={support} />}
    </Block>
  );
}

function Offer({ phrase, onDone }: { phrase: string; onDone: () => void }) {
  const busy = useAtomValue(shieldBusyAtom);
  const [said, setSaid] = useState<PasskeyUnlock | null>(null);
  async function turnOn() {
    const result = await addShieldPasskey(phrase);
    if (result === 'ok') onDone();
    else setSaid(result);
  }
  return (
    <div className="flex flex-col gap-2">
      <p id="shield-offer" className="text-sm text-textSecondary">
        unlock with face id or fingerprint next time
      </p>
      <div className="flex flex-wrap gap-1.5">
        <Button id="shield-offer-on" size="sm" variant="primary" disabled={busy} onClick={() => void turnOn()}>
          turn on passkey unlock
        </Button>
        <Button id="shield-offer-later" size="sm" onClick={onDone}>
          not now
        </Button>
      </div>
      <Status id="shield-offer-status" text={passkeyWords(said)} quiet />
    </div>
  );
}

function LockedSheet({ onReset }: { onReset: () => void }) {
  const [sure, setSure] = useState(false);
  return (
    <div className="flex flex-wrap justify-end gap-1.5">
      <Button id="shield-open-unlock" size="sm" variant="primary" onClick={openUnlockSheet}>
        unlock
      </Button>
      {sure ? (
        <>
          <Button id="shield-reset" size="sm" variant="danger" onClick={onReset}>
            sure? old messages stay locked
          </Button>
          <Button size="sm" onClick={() => setSure(false)}>
            keep
          </Button>
        </>
      ) : (
        <Button id="shield-lost" size="sm" variant="outline-danger" onClick={() => setSure(true)}>
          lost my recovery kit
        </Button>
      )}
    </div>
  );
}

function Ready({ onReset, support }: { onReset: () => void; support: PrfSupport | null }) {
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
    <div className="flex flex-col">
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
          <input id="shield-previews" type="checkbox" checked={previews} onChange={(e) => setShieldPreviews(e.target.checked)} className={CHECKBOX} />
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
          {sure === 'off' ? (
            <>
              <Button id="shield-off-sure" size="sm" variant="danger" disabled={busy} onClick={() => void turnOffShield().then(() => setSure(null))}>
                sure? turn off
              </Button>
              <Button size="sm" onClick={() => setSure(null)}>
                keep
              </Button>
            </>
          ) : sure === 'new' ? (
            <>
              <Button id="shield-new-sure" size="sm" variant="danger" onClick={onReset}>
                sure? old messages stay locked
              </Button>
              <Button size="sm" onClick={() => setSure(null)}>
                keep
              </Button>
            </>
          ) : (
            <>
              <Button id="shield-new" size="sm" variant="outline" onClick={() => setSure('new')}>
                {unlockOn ? 'make a new kit' : 'new words'}
              </Button>
              <Button id="shield-off" size="sm" variant="outline-danger" onClick={() => setSure('off')}>
                turn off
              </Button>
            </>
          )}
        </span>
      </div>
      <Status id="shield-status" text={error} quiet />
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
      <input id="shield-can-link" type="checkbox" checked={on} onChange={(e) => void setLinkPhones(e.target.checked)} className={CHECKBOX} />
    </div>
  );
}

function Nudge({ support }: { support: PrfSupport | null }) {
  const passkeys = useAtomValue(shieldPasskeysAtom);
  const busy = useAtomValue(shieldBusyAtom);
  const [linked, setLinked] = useState(false);
  const [gone, setGone] = useState(() => !nudgeDue());
  const [said, setSaid] = useState<PasskeyUnlock | null>(null);

  useEffect(() => {
    let live = true;
    void hasLinkCopy().then((has) => live && setLinked(has));
    return () => {
      live = false;
    };
  }, [passkeys]);

  if (gone || support !== 'maybe' || passkeys === null || passkeys.length > 0 || !linked) return null;
  return (
    <div id="shield-nudge" className="mb-2 flex flex-col gap-2 rounded-card border border-primaryStroke bg-backgroundTertiary/40 p-3">
      <p className="text-sm font-semibold text-textPrimary">skip the words next time</p>
      <div className="flex flex-wrap gap-1.5">
        <Button
          id="shield-nudge-on"
          size="sm"
          variant="primary"
          disabled={busy}
          onClick={() =>
            void addShieldPasskey().then((result) => {
              setSaid(result);
              if (result === 'ok') setGone(true);
            })
          }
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
    </div>
  );
}

const day = (ms: number) => new Date(ms).toLocaleDateString();

function Passkeys({ support }: { support: PrfSupport | null }) {
  const passkeys = useAtomValue(shieldPasskeysAtom);
  const busy = useAtomValue(shieldBusyAtom);
  const [said, setSaid] = useState<PasskeyUnlock | null>(null);
  const list = passkeys ?? [];

  return (
    <div id="shield-passkeys" className="flex flex-col gap-1.5 py-1.5">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5">
        <span className="text-sm font-semibold text-textPrimary">passkeys</span>
        {support === 'maybe' ? (
          <Button
            id="shield-passkey-add"
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => {
              setSaid(null);
              void addShieldPasskey().then((result) => setSaid(result === 'none' ? 'unsupported' : result));
            }}
          >
            add a passkey
          </Button>
        ) : (
          support === 'no' && <span className="text-xs text-textTertiary">{PASSKEY_WORDS.unsupported}</span>
        )}
      </div>
      {list.length === 0 && passkeys !== null && <p className="text-sm text-textTertiary">no passkeys yet</p>}
      {list.length > 0 && (
        <ul className="flex flex-col gap-1.5">
          {list.map((p) => (
            <PasskeyRow key={p.cred_hash} passkey={p} last={list.length === 1} />
          ))}
        </ul>
      )}
      <Status id="shield-passkey-status" text={said === 'none' ? 'unlock again first' : passkeyWords(said)} quiet />
    </div>
  );
}

function PasskeyRow({ passkey, last }: { passkey: ShieldPasskey; last: boolean }) {
  const busy = useAtomValue(shieldBusyAtom);
  const [mode, setMode] = useState<'view' | 'rename' | 'remove'>('view');
  const [label, setLabel] = useState(passkey.label);
  const id = passkey.cred_hash.slice(0, 8);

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
        <div className="flex flex-col gap-1.5">
          <p className="text-xs text-textSecondary">{last ? "you'll still have this device and your kit" : 'also delete it in your password manager'}</p>
          <div className="flex flex-wrap gap-1.5">
            <Button
              id={`shield-passkey-remove-${id}`}
              size="sm"
              variant="danger"
              disabled={busy}
              onClick={() => void removeShieldPasskey(passkey.cred_hash).then((done) => done || setMode('view'))}
            >
              sure? remove
            </Button>
            <Button size="sm" onClick={() => setMode('view')}>
              keep
            </Button>
          </div>
        </div>
      )}
    </li>
  );
}
