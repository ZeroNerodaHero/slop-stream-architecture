import { RiCloseLine, RiLockLine } from '@remixicon/react';
import { useAtomValue } from 'jotai';
import {
  type FormEvent,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  type SyntheticEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState
} from 'react';

import { confirmSetup, resetShield, shieldBusyAtom, shieldErrorAtom } from '@/infra/atoms/shield-atoms';
import { closeShieldSetup, shieldOfferAtom, shieldPasskeysOnAtom, shieldSetupAtom, shieldUnlockOnAtom } from '@/infra/atoms/shield-state';
import { prfSupport, resetNudge } from '@/infra/shield/passkey';
import { confirmPositions, newPhrase, normalize } from '@/infra/shield/phrase';
import { store } from '@/infra/store';
import { TOOL } from '@/shared-components/about/BlockTools';
import { Button } from '@/shared-components/Button';
import { ConfirmDialog } from '@/shared-components/ConfirmDialog';
import { INPUT } from '@/shared-components/input';
import { focusOnOpen, SHEET_DIALOG, SheetGrab, useSheetBack } from '@/shared-components/MobileSheet';
import { Tooltip } from '@/shared-components/Tooltip';
import { cn } from '@/utils/cn';

type Step = { kind: 'intro' } | { kind: 'words'; phrase: string } | { kind: 'confirm'; phrase: string; ask: number[] };

const TITLES = { intro: 'private messages', words: 'recovery words', confirm: 'quick check' } as const;
const NUMBER = { intro: 1, words: 2, confirm: 3 } as const;
const GHOST = Array.from({ length: 12 }, () => 'word');
const FOOTER = 'mt-auto grid grid-cols-[1fr_auto_1fr] items-center gap-3 pt-5';
const BODY = 'flex flex-1 flex-col justify-center';
const STEP = 'col-start-1 row-start-1 flex min-w-0 flex-col';

export function ShieldSetupModal() {
  const setup = useAtomValue(shieldSetupAtom);
  if (!setup) return null;
  return <SetupDialog reset={setup.reset} />;
}

function SetupDialog({ reset }: { reset: boolean }) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const pressedBackdrop = useRef(false);
  const [step, setStep] = useState<Step>(() => (reset ? { kind: 'words', phrase: newPhrase() } : { kind: 'intro' }));
  const [asking, setAsking] = useState(false);
  const unlockOn = useAtomValue(shieldUnlockOnAtom);
  const passkeysOn = useAtomValue(shieldPasskeysOnAtom);
  const dirty = step.kind !== 'intro';

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || dialog.open) return;
    dialog.showModal();
    return () => {
      if (dialog.open) dialog.close();
    };
  }, []);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog?.open) focusOnOpen(dialog, '[data-first]');
  }, [step.kind]);

  const close = () => dialogRef.current?.close();
  const leave = () => {
    if (dirty) setAsking(true);
    else close();
  };
  useSheetBack(leave, !asking);

  const onPointerDown = (e: PointerEvent<HTMLDialogElement>) => {
    pressedBackdrop.current = e.target === e.currentTarget;
  };
  const onClick = (e: MouseEvent<HTMLDialogElement>) => {
    if (pressedBackdrop.current && e.target === e.currentTarget) leave();
  };
  const onCancel = (e: SyntheticEvent<HTMLDialogElement>) => {
    if (!dirty || e.target !== e.currentTarget) return;
    e.preventDefault();
    setAsking(true);
  };
  const keep = () => {
    setAsking(false);
    const dialog = dialogRef.current;
    if (dialog) dialog.style.transform = '';
  };

  async function finish(phrase: string) {
    if (reset) resetNudge();
    if (unlockOn && passkeysOn && (await prfSupport()) === 'maybe') store.set(shieldOfferAtom, phrase);
    close();
  }

  const n = NUMBER[step.kind];

  return (
    <dialog
      ref={dialogRef}
      id="shield-setup-dialog"
      data-sheet=""
      data-step={step.kind}
      aria-labelledby="shield-setup-title"
      onPointerDown={onPointerDown}
      onClick={onClick}
      onCancel={onCancel}
      onClose={(event) => {
        event.stopPropagation();
        closeShieldSetup();
      }}
      className={cn(
        'm-auto w-[min(420px,calc(100vw-3rem))] md:rounded-panel border border-primaryStroke bg-backgroundSecondary p-5 text-base text-textPrimary backdrop:bg-black/30',
        SHEET_DIALOG
      )}
    >
      <SheetGrab onDismiss={leave} />
      <h2 id="shield-setup-title" className="relative flex items-center gap-3 border-l-4 border-primaryBlue pl-3 pr-10 text-xl font-semibold leading-tight">
        {TITLES[step.kind]}
        <span className="sr-only">step {n} of 3</span>
      </h2>
      <Tooltip at="left" content="close">
        <button id="shield-setup-close" type="button" aria-label="close" onClick={leave} className={cn(TOOL, 'absolute right-3.5 top-3.5')}>
          <RiCloseLine size={14} aria-hidden />
        </button>
      </Tooltip>
      <div className="mt-4 grid">
        <div aria-hidden inert className={cn(STEP, 'invisible')}>
          <Words words={GHOST} footer={<GhostFooter n={n} />} />
        </div>
        {step.kind === 'intro' && <Intro n={n} onCancel={close} onNext={() => setStep({ kind: 'words', phrase: newPhrase() })} />}
        {step.kind === 'words' && (
          <div className={STEP}>
            <Words
              id="shield-kit-words"
              words={step.phrase.split(' ')}
              footer={
                <div className={FOOTER}>
                  <div className="justify-self-start">
                    {reset ? (
                      <Button id="shield-cancel" size="sm" onClick={leave}>
                        cancel
                      </Button>
                    ) : (
                      <Button id="shield-back" size="sm" onClick={() => setStep({ kind: 'intro' })}>
                        back
                      </Button>
                    )}
                  </div>
                  <Dots n={n} />
                  <div className="justify-self-end">
                    <Button
                      id="shield-wrote"
                      data-first
                      size="sm"
                      variant="primary"
                      onClick={() => setStep({ kind: 'confirm', phrase: step.phrase, ask: confirmPositions(2).sort((a, b) => a - b) })}
                    >
                      i wrote it down
                    </Button>
                  </div>
                </div>
              }
            />
          </div>
        )}
        {step.kind === 'confirm' && (
          <Confirm
            n={n}
            phrase={step.phrase}
            ask={step.ask}
            reset={reset}
            onBack={() => setStep({ kind: 'words', phrase: step.phrase })}
            onDone={() => void finish(step.phrase)}
          />
        )}
      </div>
      {asking && <ConfirmDialog id="shield-discard" title="discard setup?" yes="discard" no="keep" onYes={close} onNo={keep} />}
    </dialog>
  );
}

function Dots({ n }: { n: number }) {
  return (
    <span id="shield-setup-dots" aria-hidden className="flex items-center justify-center gap-1.5">
      {[1, 2, 3].map((i) => (
        <span key={i} className={cn('size-1.5 rounded-full', i === n ? 'bg-primaryBlue' : 'bg-primaryStroke')} />
      ))}
    </span>
  );
}

function Intro({ n, onNext, onCancel }: { n: number; onNext: () => void; onCancel: () => void }) {
  return (
    <div className={STEP}>
      <div className={cn(BODY, 'items-center gap-3 text-center')}>
        <RiLockLine aria-hidden size={40} className="text-primaryBlue" />
        <p id="shield-intro" className="text-sm text-textSecondary">
          only your devices hold the keys
        </p>
      </div>
      <div className={FOOTER}>
        <div className="justify-self-start">
          <Button id="shield-cancel" size="sm" onClick={onCancel}>
            cancel
          </Button>
        </div>
        <Dots n={n} />
        <div className="justify-self-end">
          <Button id="shield-intro-next" data-first size="sm" variant="primary" onClick={onNext}>
            next
          </Button>
        </div>
      </div>
    </div>
  );
}

function Words({ id, words, footer }: { id?: string; words: string[]; footer: ReactNode }) {
  return (
    <>
      <div className={BODY}>
        <p className="truncate text-sm text-textSecondary">write these down</p>
        <ol id={id} aria-label="your 12 words" className="mt-3 grid grid-cols-2 gap-2 min-[400px]:grid-cols-3">
          {words.map((word, i) => (
            <li key={i} className="flex h-9 min-w-0 items-center gap-1.5 rounded-control border border-primaryStroke bg-background px-2.5">
              <span className="w-5 shrink-0 text-right text-xs tabular-nums text-textTertiary">{i + 1}</span>
              <span className="min-w-0 truncate font-code text-sm font-semibold">{word}</span>
            </li>
          ))}
        </ol>
      </div>
      {footer}
    </>
  );
}

function GhostFooter({ n }: { n: number }) {
  return (
    <div className={FOOTER}>
      <div className="justify-self-start">
        <Button size="sm" tabIndex={-1}>
          back
        </Button>
      </div>
      <Dots n={n} />
      <div className="justify-self-end">
        <Button size="sm" variant="primary" tabIndex={-1}>
          i wrote it down
        </Button>
      </div>
    </div>
  );
}

function Confirm({ n, phrase, ask, reset, onBack, onDone }: { n: number; phrase: string; ask: number[]; reset: boolean; onBack: () => void; onDone: () => void }) {
  const busy = useAtomValue(shieldBusyAtom);
  const error = useAtomValue(shieldErrorAtom);
  const words = phrase.split(' ');
  const [typed, setTyped] = useState<string[]>(() => ask.map(() => ''));
  const [bad, setBad] = useState<boolean[]>(() => ask.map(() => false));
  const [shaking, setShaking] = useState<boolean[]>(() => ask.map(() => false));
  const matches = ask.map((at, i) => normalize(typed[i] ?? '') === words[at]);
  const ok = matches.every(Boolean);
  const wrong = bad.findIndex(Boolean);
  const status = wrong >= 0 ? `word ${(ask[wrong] ?? 0) + 1} doesn't match` : error;

  const flag = (which: number[]) => {
    const hit = which.filter((i) => (typed[i] ?? '').trim() && !matches[i]);
    setBad((b) => b.map((v, i) => (which.includes(i) ? hit.includes(i) : v)));
    if (hit.length) setShaking((s) => s.map((v, i) => v || hit.includes(i)));
  };

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!ok) {
      flag(ask.map((_, i) => i));
      return;
    }
    if (busy) return;
    const done = await (reset ? resetShield(phrase) : confirmSetup(phrase));
    if (done === 'ok') onDone();
  }

  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== 'Enter' || ok) return;
    e.preventDefault();
    flag(ask.map((_, i) => i));
  };

  return (
    <form className={STEP} onSubmit={(e) => void submit(e)}>
      <div className={BODY}>
        <p id="shield-confirm-ask" className="text-sm text-textSecondary">
          enter word #{(ask[0] ?? 0) + 1} and #{(ask[1] ?? 0) + 1}
        </p>
        <div className="mt-3 grid grid-cols-2 gap-2">
          {ask.map((at, i) => (
            <div key={at} className="relative min-w-0">
              <label htmlFor={`shield-confirm-${at + 1}`} className="sr-only">
                word {at + 1}
              </label>
              <input
                id={`shield-confirm-${at + 1}`}
                data-first={i === 0 ? '' : undefined}
                value={typed[i] ?? ''}
                onChange={(e) => {
                  setTyped((t) => t.map((v, j) => (j === i ? e.target.value : v)));
                  setBad((b) => b.map((v, j) => (j === i ? false : v)));
                }}
                onBlur={() => flag([i])}
                onKeyDown={onKey}
                onAnimationEnd={() => setShaking((s) => s.map((v, j) => (j === i ? false : v)))}
                aria-invalid={bad[i] || undefined}
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                placeholder="word"
                className={cn(INPUT, bad[i] && 'border-decrease focus:border-decrease', shaking[i] && 'motion-safe:animate-shake')}
              />
            </div>
          ))}
        </div>
        <div className="relative">
          <p id="shield-confirm-status" aria-live="polite" className="sr-only">
            {status}
          </p>
        </div>
      </div>
      <div className={FOOTER}>
        <div className="justify-self-start">
          <Button id="shield-back" size="sm" onClick={onBack}>
            back
          </Button>
        </div>
        <Dots n={n} />
        <div className="justify-self-end">
          <Button id="shield-confirm" type="submit" size="sm" variant="primary" disabled={busy || !ok}>
            done
          </Button>
        </div>
      </div>
    </form>
  );
}
