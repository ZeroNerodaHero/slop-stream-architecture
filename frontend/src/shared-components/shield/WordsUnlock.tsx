import { RiClipboardLine, RiLoader4Line } from '@remixicon/react';
import { useAtomValue } from 'jotai';
import { type ClipboardEvent, type FormEvent, type KeyboardEvent, useRef, useState } from 'react';

import { shieldBusyAtom, shieldErrorAtom, unlockShield } from '@/infra/atoms/shield-atoms';
import { fillWords, isWord, pastedWords, validate, WORDS } from '@/infra/shield/phrase';
import { store } from '@/infra/store';
import { Button } from '@/shared-components/Button';
import { INPUT } from '@/shared-components/input';
import { Tooltip } from '@/shared-components/Tooltip';
import { cn } from '@/utils/cn';

const CELL = cn(
  INPUT.replace('rounded-control', 'rounded-r-control'),
  'h-9 min-w-[calc(8ch_+_1.25rem_+_1px)] flex-1 border-l-0 px-2.5 font-code text-sm font-semibold transition-colors duration-200 placeholder:font-sans placeholder:font-normal placeholder:text-textTertiary placeholder:opacity-60 max-md:min-h-9'
);
const BADGE = 'flex w-7 shrink-0 items-center justify-center rounded-l-control font-code text-xs font-bold tabular-nums transition-colors duration-200';
const BADGE_TONE = { empty: 'bg-backgroundTertiary text-textTertiary', filled: 'bg-primaryBlue text-background', bad: 'bg-decrease text-background' } as const;
const SQUARE = 'flex h-10 shrink-0 items-center justify-center px-0 max-md:h-11';
const EMPTY = Array.from({ length: WORDS }, () => '');

interface WordsUnlockProps {
  idPrefix: string;
  first?: boolean;
  hidden?: boolean;
  onTry?: (phrase: string) => void;
  onWords?: (phrase: string) => Promise<string>;
  action?: string;
}

const canRead = () => typeof navigator !== 'undefined' && typeof navigator.clipboard?.readText === 'function';

export function WordsUnlock({ idPrefix, first, hidden, onTry, onWords, action = 'unlock' }: WordsUnlockProps) {
  const busy = useAtomValue(shieldBusyAtom);
  const [cells, setCells] = useState<string[]>(EMPTY);
  const [bad, setBad] = useState<boolean[]>(() => EMPTY.map(() => false));
  const [wrong, setWrong] = useState(false);
  const [shaking, setShaking] = useState(false);
  const [said, setSaid] = useState('');
  const [paste] = useState(canRead);
  const grid = useRef<HTMLOListElement | null>(null);
  const ready = cells.every((c) => isWord(c));

  const cell = (i: number) => grid.current?.querySelector<HTMLInputElement>(`#${idPrefix}-word-${i + 1}`) ?? null;

  const put = (at: number, words: string[]) => {
    const next = fillWords(cells, at, words);
    setCells(next);
    setBad((b) => b.map((v, i) => (i >= at && i < at + words.length ? !!next[i] && !isWord(next[i] ?? '') : v)));
    setWrong(false);
    setSaid('');
    cell(Math.min(at + words.length, WORDS - 1))?.focus();
  };

  const miss = (text: string) => {
    setSaid(text);
    if (!text) return;
    setWrong(true);
    setShaking(true);
  };

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy || !ready) return;
    const phrase = cells.join(' ');
    setSaid('');
    if (!validate(phrase)) {
      miss('these words don\u2019t make a valid kit');
      return;
    }
    onTry?.(phrase);
    if (onWords) {
      const missed = await onWords(phrase);
      miss(missed);
      if (!missed) setCells(EMPTY);
      return;
    }
    const done = await unlockShield(phrase);
    miss(done === 'mismatch' ? 'wrong words for this account' : done === null ? store.get(shieldErrorAtom) : '');
    if (done === 'ok') setCells(EMPTY);
  }

  const onChange = (i: number, value: string) => {
    if (/[\s,]/.test(value)) {
      put(i, pastedWords(value));
      return;
    }
    setCells((c) => c.map((v, j) => (j === i ? value : v)));
    setBad((b) => b.map((v, j) => (j === i ? false : v)));
    setWrong(false);
  };

  const onPaste = (i: number, e: ClipboardEvent<HTMLInputElement>) => {
    const words = pastedWords(e.clipboardData.getData('text'));
    if (!words.length) return;
    e.preventDefault();
    put(i, words);
  };

  const onKey = (i: number, e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === ' ' || (e.key === 'Enter' && !ready)) {
      e.preventDefault();
      cell(i + 1)?.focus();
    } else if (e.key === 'Backspace' && !cells[i] && i > 0) {
      e.preventDefault();
      cell(i - 1)?.focus();
    }
  };

  const onBlur = (i: number) => setBad((b) => b.map((v, j) => (j === i ? !!cells[i]?.trim() && !isWord(cells[i] ?? '') : v)));

  async function fromClipboard() {
    try {
      const words = pastedWords(await navigator.clipboard.readText());
      if (words.length) put(0, words);
    } catch {}
  }

  return (
    <form
      className={cn('flex w-full min-w-0 flex-col gap-3', hidden && 'invisible')}
      inert={hidden || undefined}
      aria-hidden={hidden || undefined}
      onSubmit={(e) => void submit(e)}
    >
      <ol
        ref={grid}
        id={`${idPrefix}-word-grid`}
        aria-label="your 12 words"
        onAnimationEnd={() => setShaking(false)}
        className={cn(
          'grid grid-cols-[repeat(auto-fill,minmax(max(calc(8ch_+_3rem_+_1px),calc((100%_-_1rem)_/_3)),1fr))] gap-2 font-code text-sm',
          shaking && 'motion-safe:animate-shake'
        )}
      >
        {cells.map((value, i) => (
          <li key={i} className="flex h-9 min-w-0">
            <span aria-hidden className={cn(BADGE, BADGE_TONE[bad[i] ? 'bad' : value.trim() ? 'filled' : 'empty'])}>
              {i + 1}
            </span>
            <label htmlFor={`${idPrefix}-word-${i + 1}`} className="sr-only">
              word {i + 1}
            </label>
            <input
              id={`${idPrefix}-word-${i + 1}`}
              data-first={first && i === 0 ? '' : undefined}
              value={value}
              onChange={(e) => onChange(i, e.target.value)}
              onPaste={(e) => onPaste(i, e)}
              onKeyDown={(e) => onKey(i, e)}
              onBlur={() => onBlur(i)}
              aria-invalid={bad[i] || wrong || undefined}
              autoComplete="off"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              enterKeyHint={i === WORDS - 1 ? 'done' : 'next'}
              placeholder="word"
              className={cn(CELL, (bad[i] || wrong) && 'border-decrease focus:border-decrease')}
            />
          </li>
        ))}
      </ol>
      <div className="flex items-center justify-end gap-1.5">
        {paste && (
          <Tooltip content="paste">
            <Button id={`${idPrefix}-paste`} size="sm" aria-label="paste" className={cn(SQUARE, 'w-10 max-md:w-11')} onClick={() => void fromClipboard()}>
              <RiClipboardLine aria-hidden size={16} />
            </Button>
          </Tooltip>
        )}
        <Button
          id={`${idPrefix}-unlock`}
          type="submit"
          size="sm"
          variant="primary"
          aria-busy={busy || undefined}
          className={cn(SQUARE, 'relative min-w-[76px] px-3')}
          disabled={busy || !ready}
        >
          <span className={cn(busy && 'invisible')}>{action}</span>
          {busy && <RiLoader4Line aria-hidden size={16} className="absolute motion-safe:animate-spin" />}
        </Button>
      </div>
      <p id={`${idPrefix}-unlock-status`} aria-live="polite" className="sr-only">
        {said}
      </p>
    </form>
  );
}
