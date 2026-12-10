import { useAtomValue } from 'jotai';
import { type FormEvent, useEffect, useMemo, useState } from 'react';

import {
  confirmSetup,
  loadShield,
  lockShield,
  resetShield,
  shieldBusyAtom,
  shieldErrorAtom,
  shieldStorageAtom,
  turnOffShield,
  unlockShield
} from '@/infra/atoms/shield-atoms';
import { setShieldPreviews, shieldPreviewsAtom } from '@/infra/atoms/settings-atoms';
import { shieldConfigAtom, shieldMeAtom, shieldStateAtom } from '@/infra/atoms/shield-state';
import { confirmPositions, newPhrase, normalize, suggest, validate } from '@/infra/shield/phrase';
import { Button } from '@/shared-components/Button';
import { INPUT } from '@/shared-components/input';
import { Block, CHECKBOX, Status } from '@/shared-components/user-modal/parts';
import { cn } from '@/utils/cn';

type Step = { kind: 'idle' } | { kind: 'words'; phrase: string; reset: boolean } | { kind: 'confirm'; phrase: string; reset: boolean; ask: number[] };

const ROW = 'flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 py-1.5';

const WORD_BOX = 'flex min-w-0 items-baseline gap-1.5 rounded-control border border-primaryStroke bg-backgroundSecondary px-2 py-1 text-sm';

export function ShieldSettingsSection() {
  const state = useAtomValue(shieldStateAtom);
  const [step, setStep] = useState<Step>({ kind: 'idle' });

  useEffect(() => {
    void loadShield();
  }, []);

  if (state === 'hidden') return null;

  const start = (reset: boolean) => setStep({ kind: 'words', phrase: newPhrase(), reset });

  return (
    <Block id="shield-settings" title="private messages" tip="your 12 words unlock private messages">
      {state === 'unsupported' && <p className="text-sm text-textSecondary">this browser can't do private messages</p>}
      {step.kind === 'words' && <Words phrase={step.phrase} onNext={() => setStep({ ...step, kind: 'confirm', ask: confirmPositions() })} onCancel={() => setStep({ kind: 'idle' })} />}
      {step.kind === 'confirm' && (
        <Confirm
          phrase={step.phrase}
          ask={step.ask}
          reset={step.reset}
          onBack={() => setStep({ kind: 'words', phrase: step.phrase, reset: step.reset })}
          onDone={() => setStep({ kind: 'idle' })}
        />
      )}
      {step.kind === 'idle' && state === 'off' && (
        <Button id="shield-setup" size="sm" variant="primary" onClick={() => start(false)}>
          set up
        </Button>
      )}
      {step.kind === 'idle' && state === 'locked' && <Unlock onReset={() => start(true)} />}
      {step.kind === 'idle' && state === 'ready' && <Ready onReset={() => start(true)} />}
    </Block>
  );
}

function Words({ phrase, onNext, onCancel }: { phrase: string; onNext: () => void; onCancel: () => void }) {
  const words = phrase.split(' ');
  return (
    <div className="flex flex-col gap-2">
      <ol id="shield-words" aria-label="your 12 words" className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
        {words.map((word, i) => (
          <li key={i} className={WORD_BOX}>
            <span className="w-5 shrink-0 text-right text-xs text-textTertiary">{i + 1}</span>
            <span className="truncate font-semibold">{word}</span>
          </li>
        ))}
      </ol>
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

function Unlock({ onReset }: { onReset: () => void }) {
  const busy = useAtomValue(shieldBusyAtom);
  const error = useAtomValue(shieldErrorAtom);
  const [phrase, setPhrase] = useState('');
  const [said, setSaid] = useState('');
  const [sure, setSure] = useState(false);
  const last = phrase.endsWith(' ') ? '' : (phrase.split(/\s+/).pop() ?? '');
  const hints = useMemo(() => (last.length >= 2 ? suggest(last, 4).filter((w) => w !== normalize(last)) : []), [last]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!validate(phrase)) {
      setSaid('not 12 valid words');
      return;
    }
    const done = await unlockShield(phrase);
    setSaid(done === 'mismatch' ? 'wrong words for this account' : '');
    if (done === 'ok') setPhrase('');
  }

  const pick = (word: string) => setPhrase((p) => `${p.replace(/\S*$/, '')}${word} `);

  return (
    <form className="flex flex-col gap-2" onSubmit={(e) => void submit(e)}>
      <label htmlFor="shield-phrase" className="sr-only">
        your 12 words
      </label>
      <div className="flex flex-wrap gap-1.5">
        <input
          id="shield-phrase"
          value={phrase}
          onChange={(e) => {
            setPhrase(e.target.value);
            setSaid('');
          }}
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          placeholder="words"
          aria-describedby="shield-phrase-hint"
          className={cn(INPUT, 'min-w-0 flex-1 basis-60')}
        />
        <Button id="shield-unlock" type="submit" size="sm" variant="primary" className="max-md:min-h-10" disabled={busy || !phrase.trim()}>
          unlock
        </Button>
      </div>
      <p id="shield-phrase-hint" className="text-xs text-textTertiary">
        enter your 12 words to read
      </p>
      {hints.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {hints.map((w) => (
            <Button key={w} size="sm" variant="outline" onClick={() => pick(w)}>
              {w}
            </Button>
          ))}
        </div>
      )}
      <Status id="shield-unlock-status" text={said || error} quiet />
      <div className="flex flex-wrap gap-1.5">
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
            lost my words
          </Button>
        )}
      </div>
    </form>
  );
}

function Ready({ onReset }: { onReset: () => void }) {
  const busy = useAtomValue(shieldBusyAtom);
  const error = useAtomValue(shieldErrorAtom);
  const storage = useAtomValue(shieldStorageAtom);
  const kid = useAtomValue(shieldMeAtom)?.key?.kid ?? '';
  const unfurl = !!useAtomValue(shieldConfigAtom)?.enabled.unfurl;
  const previews = useAtomValue(shieldPreviewsAtom);
  const [sure, setSure] = useState<'off' | 'new' | null>(null);

  return (
    <div className="flex flex-col">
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
      <div className={ROW}>
        <span className="text-sm font-semibold text-textPrimary">your 12 words</span>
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
                new words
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
