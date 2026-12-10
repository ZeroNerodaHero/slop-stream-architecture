import { useAtomValue } from 'jotai';
import { type FormEvent, useMemo, useState } from 'react';

import { shieldBusyAtom, shieldErrorAtom, unlockShield } from '@/infra/atoms/shield-atoms';
import { normalize, suggest, validate } from '@/infra/shield/phrase';
import { Button } from '@/shared-components/Button';
import { INPUT } from '@/shared-components/input';
import { Status } from '@/shared-components/user-modal/parts';
import { cn } from '@/utils/cn';

interface WordsUnlockProps {
  idPrefix: string;
  hint: string;
  lost?: { label: string; onReset: () => void };
  onTry?: (phrase: string) => void;
  onWords?: (phrase: string) => Promise<string>;
  action?: string;
}

export function WordsUnlock({ idPrefix, hint, lost, onTry, onWords, action = 'unlock' }: WordsUnlockProps) {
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
    onTry?.(phrase);
    if (onWords) {
      const wrong = await onWords(phrase);
      setSaid(wrong);
      if (!wrong) setPhrase('');
      return;
    }
    const done = await unlockShield(phrase);
    setSaid(done === 'mismatch' ? 'wrong words for this account' : '');
    if (done === 'ok') setPhrase('');
  }

  const pick = (word: string) => setPhrase((p) => `${p.replace(/\S*$/, '')}${word} `);

  return (
    <form className="flex flex-col gap-2" onSubmit={(e) => void submit(e)}>
      <label htmlFor={`${idPrefix}-phrase`} className="sr-only">
        your 12 words
      </label>
      <div className="flex flex-wrap gap-1.5">
        <input
          id={`${idPrefix}-phrase`}
          value={phrase}
          onChange={(e) => {
            setPhrase(e.target.value);
            setSaid('');
          }}
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          placeholder="words"
          aria-describedby={`${idPrefix}-phrase-hint`}
          className={cn(INPUT, 'min-w-0 flex-1 basis-60')}
        />
        <Button id={`${idPrefix}-unlock`} type="submit" size="sm" variant="primary" className="max-md:min-h-10" disabled={busy || !phrase.trim()}>
          {action}
        </Button>
      </div>
      <p id={`${idPrefix}-phrase-hint`} className="text-xs text-textTertiary">
        {hint}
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
