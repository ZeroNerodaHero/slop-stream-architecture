import './shield-kit-print.css';

import { useAtomValue } from 'jotai';
import { type FormEvent, lazy, Suspense, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';

import { meAtom } from '@/infra/atoms/auth-atoms';
import {
  addShieldPasskey,
  confirmSetup,
  hasLinkCopy,
  loadShield,
  lockShield,
  type PasskeyUnlock,
  removeShieldPasskey,
  renameShieldPasskey,
  resetShield,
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
  openUnlockSheet,
  shieldConfigAtom,
  shieldLinkOnAtom,
  shieldMeAtom,
  shieldPasskeysAtom,
  shieldPasskeysOnAtom,
  shieldStateAtom,
  shieldUnlockOnAtom
} from '@/infra/atoms/shield-state';
import type { ShieldPasskey } from '@/infra/api';
import { dismissNudge, nudgeDue, PASSKEY_WORDS, type PrfSupport, prfSupport, resetNudge } from '@/infra/shield/passkey';
import { confirmPositions, newPhrase, normalize } from '@/infra/shield/phrase';
import { kitFileName, kitText } from '@/infra/shield/unlock-logic';
import { Button } from '@/shared-components/Button';
import { INPUT } from '@/shared-components/input';
import { WordsUnlock } from '@/shared-components/shield/WordsUnlock';
import { Block, CHECKBOX, Status } from '@/shared-components/user-modal/parts';
import { cn } from '@/utils/cn';

const LinkGiver = lazy(() => import('@/shared-components/shield/LinkGiver').then((m) => ({ default: m.LinkGiver })));

type Step =
  | { kind: 'idle' }
  | { kind: 'intro' }
  | { kind: 'words'; phrase: string; reset: boolean }
  | { kind: 'confirm'; phrase: string; reset: boolean; ask: number[] }
  | { kind: 'offer'; phrase: string }
  | { kind: 'done' };

const ROW = 'flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 py-1.5';

const WORD_BOX = 'flex min-w-0 items-baseline gap-1.5 rounded-control border border-primaryStroke bg-backgroundSecondary px-2 py-1 text-sm';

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
  const support = usePrfSupport(passkeysOn);
  const [step, setStep] = useState<Step>({ kind: 'idle' });

  useEffect(() => {
    void loadShield();
  }, []);

  useEffect(() => {
    if (passkeysOn && state === 'ready') void loadShieldPasskeys();
  }, [passkeysOn, state]);

  if (state === 'hidden') return null;

  const start = (reset: boolean) => setStep(unlockOn && !reset ? { kind: 'intro' } : { kind: 'words', phrase: newPhrase(), reset });
  const finish = (phrase: string, reset: boolean) => {
    if (reset) resetNudge();
    if (unlockOn && passkeysOn && support === 'maybe') setStep({ kind: 'offer', phrase });
    else setStep(unlockOn ? { kind: 'done' } : { kind: 'idle' });
  };

  return (
    <Block id="shield-settings" title="private messages" tip={unlockOn ? 'unlock with a passkey, recovery kit as backup' : 'your 12 words unlock private messages'}>
      {state === 'unsupported' && <p className="text-sm text-textSecondary">this browser can&apos;t do private messages</p>}
      {step.kind === 'intro' && <Intro onNext={() => setStep({ kind: 'words', phrase: newPhrase(), reset: false })} onCancel={() => setStep({ kind: 'idle' })} />}
      {step.kind === 'words' &&
        (unlockOn ? (
          <Kit phrase={step.phrase} onNext={() => setStep({ ...step, kind: 'confirm', ask: confirmPositions() })} onCancel={() => setStep({ kind: 'idle' })} />
        ) : (
          <Words phrase={step.phrase} onNext={() => setStep({ ...step, kind: 'confirm', ask: confirmPositions() })} onCancel={() => setStep({ kind: 'idle' })} />
        ))}
      {step.kind === 'confirm' && (
        <Confirm
          phrase={step.phrase}
          ask={step.ask}
          reset={step.reset}
          onBack={() => setStep({ kind: 'words', phrase: step.phrase, reset: step.reset })}
          onDone={() => finish(step.phrase, step.reset)}
        />
      )}
      {step.kind === 'offer' && <Offer phrase={step.phrase} onDone={() => setStep({ kind: 'done' })} />}
      {step.kind === 'done' && (
        <div className="flex flex-wrap items-center gap-3">
          <p id="shield-setup-done" className="text-sm font-semibold text-increase">
            private messages are on
          </p>
          <Button id="shield-setup-close" size="sm" onClick={() => setStep({ kind: 'idle' })}>
            done
          </Button>
        </div>
      )}
      {step.kind === 'idle' && state === 'off' && (
        <Button id="shield-setup" size="sm" variant="primary" onClick={() => start(false)}>
          set up
        </Button>
      )}
      {step.kind === 'idle' &&
        state === 'locked' &&
        (unlockOn ? (
          <LockedSheet onReset={() => start(true)} />
        ) : (
          <WordsUnlock idPrefix="shield" hint="enter your 12 words to read" lost={{ label: 'lost my words', onReset: () => start(true) }} />
        ))}
      {step.kind === 'idle' && state === 'ready' && <Ready onReset={() => start(true)} support={support} />}
    </Block>
  );
}

function Intro({ onNext, onCancel }: { onNext: () => void; onCancel: () => void }) {
  return (
    <div className="flex flex-col gap-2">
      <p id="shield-intro" className="text-sm text-textSecondary">
        only your devices hold the keys
      </p>
      <div className="flex flex-wrap gap-1.5">
        <Button id="shield-intro-next" size="sm" variant="primary" onClick={onNext}>
          next
        </Button>
        <Button id="shield-cancel" size="sm" onClick={onCancel}>
          cancel
        </Button>
      </div>
    </div>
  );
}

function WordGrid({ id, words }: { id: string; words: string[] }) {
  return (
    <ol id={id} aria-label="your 12 words" className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
      {words.map((word, i) => (
        <li key={i} className={WORD_BOX}>
          <span className="w-5 shrink-0 text-right text-xs text-textTertiary">{i + 1}</span>
          <span className="truncate font-semibold">{word}</span>
        </li>
      ))}
    </ol>
  );
}

function Words({ phrase, onNext, onCancel }: { phrase: string; onNext: () => void; onCancel: () => void }) {
  const words = phrase.split(' ');
  return (
    <div className="flex flex-col gap-2">
      <WordGrid id="shield-words" words={words} />
      <p className="text-sm text-textSecondary">write these down. no reset.</p>
      <div className="flex flex-wrap gap-1.5">
        <Button id="shield-wrote" size="sm" variant="primary" onClick={onNext}>
          i wrote them down
        </Button>
        <Button id="shield-print" size="sm" onClick={() => window.print()}>
          print
        </Button>
        <Button id="shield-cancel" size="sm" onClick={onCancel}>
          cancel
        </Button>
      </div>
    </div>
  );
}

function download(name: string, words: string[]) {
  const url = URL.createObjectURL(new Blob([kitText(name, words, new Date())], { type: 'text/plain;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = kitFileName(name);
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 0);
}

function Kit({ phrase, onNext, onCancel }: { phrase: string; onNext: () => void; onCancel: () => void }) {
  const name = useAtomValue(meAtom) ?? '';
  const words = phrase.split(' ');
  const [today] = useState(() => new Date().toISOString().slice(0, 10));
  return (
    <div className="flex flex-col gap-2">
      <p id="shield-kit-title" className="text-sm font-semibold text-textPrimary">
        your recovery kit
      </p>
      <p className="text-sm text-textSecondary">only if you lose every device</p>
      <WordGrid id="shield-kit-words" words={words} />
      <div className="flex flex-wrap gap-1.5">
        <Button id="shield-kit-download" size="sm" onClick={() => download(name, words)}>
          download
        </Button>
        <Button id="shield-kit-print-button" size="sm" onClick={() => window.print()}>
          print
        </Button>
        <Button id="shield-wrote" size="sm" variant="primary" onClick={onNext}>
          i saved it
        </Button>
        <Button id="shield-cancel" size="sm" onClick={onCancel}>
          cancel
        </Button>
      </div>
      {createPortal(
        <section id="shield-kit-print" aria-hidden>
          <h1>nodentity recovery kit</h1>
          <p>
            {name} · {today}
          </p>
          <ol>
            {words.map((word, i) => (
              <li key={i}>
                {i + 1}. {word}
              </li>
            ))}
          </ol>
          <p>Anyone with these words can read your private messages</p>
        </section>,
        document.body
      )}
    </div>
  );
}

function Confirm({ phrase, ask, reset, onBack, onDone }: { phrase: string; ask: number[]; reset: boolean; onBack: () => void; onDone: () => void }) {
  const busy = useAtomValue(shieldBusyAtom);
  const error = useAtomValue(shieldErrorAtom);
  const words = phrase.split(' ');
  const [typed, setTyped] = useState<string[]>(() => ask.map(() => ''));
  const [miss, setMiss] = useState(false);
  const all = typed.every((t) => t.trim());

  async function submit(e: FormEvent) {
    e.preventDefault();
    const ok = ask.every((at, i) => normalize(typed[i] ?? '') === words[at]);
    setMiss(!ok);
    if (!ok) return;
    const done = await (reset ? resetShield(phrase) : confirmSetup(phrase));
    if (done === 'ok') onDone();
  }

  return (
    <form className="flex flex-col gap-2" onSubmit={(e) => void submit(e)}>
      <div className="flex flex-wrap gap-1.5">
        {ask.map((at, i) => (
          <label key={at} className="flex min-w-0 flex-1 basis-28 flex-col gap-1 text-sm font-semibold text-textSecondary">
            word {at + 1}
            <input
              id={`shield-confirm-${at + 1}`}
              value={typed[i] ?? ''}
              onChange={(e) => setTyped((t) => t.map((v, j) => (j === i ? e.target.value : v)))}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              placeholder="word"
              className={INPUT}
            />
          </label>
        ))}
      </div>
      <div className="flex flex-wrap gap-1.5">
        <Button id="shield-confirm" type="submit" size="sm" variant="primary" disabled={busy || !all}>
          confirm
        </Button>
        <Button id="shield-back" size="sm" onClick={onBack}>
          back
        </Button>
      </div>
      <Status id="shield-confirm-status" text={miss ? 'not a match' : error} quiet />
    </form>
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
    <div className="flex flex-wrap gap-1.5">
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
