import { RiLoader4Line, RiLockLine } from '@remixicon/react';
import { useAtomValue } from 'jotai';
import { type FormEvent, useMemo, useState } from 'react';

import { shieldBusyAtom, shieldErrorAtom, unlockShield } from '@/infra/atoms/shield-atoms';
import { normalize, suggest, validate } from '@/infra/shield/phrase';
import { store } from '@/infra/store';
import { Button } from '@/shared-components/Button';
import { INPUT } from '@/shared-components/input';
import { Status } from '@/shared-components/user-modal/parts';
import { cn } from '@/utils/cn';

const FUSED_INPUT = INPUT.replace('rounded-control', 'rounded-r-control');

interface WordsUnlockProps {
  idPrefix: string;
  hint?: string;
  fused?: boolean;
  first?: boolean;
  lost?: { label: string; onReset: () => void };
  onTry?: (phrase: string) => void;
  onWords?: (phrase: string) => Promise<string>;
  action?: string;
}

export function WordsUnlock({ idPrefix, hint, fused, first, lost, onTry, onWords, action = 'unlock' }: WordsUnlockProps) {
  const busy = useAtomValue(shieldBusyAtom);
  const error = useAtomValue(shieldErrorAtom);
  const [phrase, setPhrase] = useState('');
  const [said, setSaid] = useState('');
  const [sure, setSure] = useState(false);
  const [shaking, setShaking] = useState(false);
  const last = phrase.endsWith(' ') ? '' : (phrase.split(/\s+/).pop() ?? '');
  const hints = useMemo(() => (!fused && last.length >= 2 ? suggest(last, 4).filter((w) => w !== normalize(last)) : []), [fused, last]);

  const wrong = (text: string) => {
    setSaid(text);
    if (text) setShaking(true);
  };

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    setSaid('');
    if (!validate(phrase)) {
      wrong('not 12 valid words');
      return;
    }
    onTry?.(phrase);
    if (onWords) {
      const missed = await onWords(phrase);
      wrong(missed);
      if (!missed) setPhrase('');
      return;
    }
    const done = await unlockShield(phrase);
    wrong(done === 'mismatch' ? 'wrong words for this account' : done === null ? store.get(shieldErrorAtom) : '');
    if (done === 'ok') setPhrase('');
  }

  const pick = (word: string) => setPhrase((p) => `${p.replace(/\S*$/, '')}${word} `);

  const input = (className: string) => (
    <input
      id={`${idPrefix}-phrase`}
      data-first={first ? '' : undefined}
      value={phrase}
      onChange={(e) => {
        setPhrase(e.target.value);
        setSaid('');
      }}
      onAnimationEnd={() => setShaking(false)}
      aria-invalid={(fused && !!said) || undefined}
      autoComplete="off"
      autoCapitalize="none"
      spellCheck={false}
      placeholder="words"
      aria-describedby={hint ? `${idPrefix}-phrase-hint` : undefined}
      className={className}
    />
  );

  if (fused)
    return (
      <form className="flex w-full min-w-0 gap-1.5" onSubmit={(e) => void submit(e)}>
        <label htmlFor={`${idPrefix}-phrase`} className="sr-only">
          your 12 words
        </label>
        <div className="flex min-w-0 flex-1">
          <span
            aria-hidden
            className={cn(
              'flex h-10 w-10 shrink-0 items-center justify-center rounded-l-control bg-primaryBlue text-background transition-colors duration-200 max-md:h-11 max-md:w-11',
              said && 'bg-decrease'
            )}
          >
            <RiLockLine size={16} />
          </span>
          {input(
            cn(
              FUSED_INPUT,
              'h-10 min-w-0 flex-1 border-l-0 transition-colors duration-200 max-md:h-11',
              said && 'border-decrease focus:border-decrease',
              shaking && 'motion-safe:animate-shake'
            )
          )}
        </div>
        <Button
          id={`${idPrefix}-unlock`}
          type="submit"
          size="sm"
          variant="primary"
          aria-busy={busy || undefined}
          className="flex h-10 w-[76px] shrink-0 items-center justify-center px-0 max-md:h-11"
          disabled={busy || !phrase.trim()}
        >
          {busy ? <RiLoader4Line aria-hidden size={16} className="motion-safe:animate-spin" /> : action}
          {busy && <span className="sr-only">{action}</span>}
        </Button>
        <p id={`${idPrefix}-unlock-status`} aria-live="polite" className="sr-only">
          {said}
        </p>
      </form>
    );

  return (
    <form className="flex flex-col gap-2" onSubmit={(e) => void submit(e)}>
      <label htmlFor={`${idPrefix}-phrase`} className="sr-only">
        your 12 words
      </label>
      <div className="flex flex-wrap gap-1.5">
        {input(cn(INPUT, 'min-w-0 flex-1 basis-60', shaking && 'motion-safe:animate-shake'))}
        <Button id={`${idPrefix}-unlock`} type="submit" size="sm" variant="primary" className="max-md:min-h-10" disabled={busy || !phrase.trim()}>
          {action}
        </Button>
      </div>
      {hint && (
        <p id={`${idPrefix}-phrase-hint`} className="text-xs text-textTertiary">
          {hint}
        </p>
      )}
      {hints.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {hints.map((w) => (
            <Button key={w} size="sm" variant="outline" onClick={() => pick(w)}>
              {w}
            </Button>
          ))}
        </div>
      )}
      <Status id={`${idPrefix}-unlock-status`} text={said || error} quiet />
      {lost && (
        <div className="flex flex-wrap gap-1.5">
          {sure ? (
            <>
              <Button id={`${idPrefix}-reset`} size="sm" variant="danger" onClick={lost.onReset}>
                sure? old messages stay locked
              </Button>
              <Button size="sm" onClick={() => setSure(false)}>
                keep
              </Button>
            </>
          ) : (
            <Button id={`${idPrefix}-lost`} size="sm" variant="outline-danger" onClick={() => setSure(true)}>
              {lost.label}
            </Button>
          )}
        </div>
      )}
    </form>
  );
}
