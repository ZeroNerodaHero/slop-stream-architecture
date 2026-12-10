import {
  type RemixiconComponentType,
  RiErrorWarningFill,
  RiForbidLine,
  RiImageLine,
  RiKey2Line,
  RiLoader4Line,
  RiLockLine,
  RiLockUnlockLine,
  RiLoginBoxLine,
  RiTimeLine,
  RiUserAddLine
} from '@remixicon/react';
import { type ReactNode, useEffect, useRef, useState } from 'react';

import { standingClock } from '@/infra/chat-standing';
import {
  type ComposerFlash,
  type ComposerIcon,
  type ComposerState,
  countShown,
  fieldDisabled,
  liveWordsOf,
  placeholderOf,
  rightSlotOf,
  secondsLeft
} from '@/infra/composer-state';
import { keepFocus } from '@/infra/keyboard';
import { Button } from '@/shared-components/Button';
import { Tooltip } from '@/shared-components/Tooltip';
import { cn } from '@/utils/cn';

const ICONS: Record<ComposerIcon, RemixiconComponentType> = {
  lock: RiLockLine,
  key: RiKey2Line,
  unlock: RiLockUnlockLine,
  spinner: RiLoader4Line,
  clock: RiTimeLine,
  login: RiLoginBoxLine,
  ban: RiForbidLine,
  picture: RiImageLine,
  follow: RiUserAddLine
};

export interface ComposerFieldProps {
  placeholder: string;
  disabled: boolean;
  'aria-describedby': string;
  'data-shake'?: number;
  className: string;
}

interface ComposerSlotProps {
  id: string;
  state: ComposerState;
  flash?: ComposerFlash | null;
  onFlashClear?: () => void;
  empty: boolean;
  count?: number | null;
  countId?: string;
  placeholder: string;
  className?: string;
  slotClassName: string;
  sendClassName: string;
  actionClassName: string;
  fieldClassName?: string;
  lead?: ReactNode;
  attach?: ReactNode;
  lists?: ReactNode;
  field: (props: ComposerFieldProps) => ReactNode;
  send: ReactNode;
  replace?: ReactNode | ((error: ReactNode) => ReactNode);
  attrs?: Record<string, string | number | undefined>;
}

export function Countdown({ until, className }: { until: number; className?: string }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const tick = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(tick);
  }, [until]);
  return <span className={cn('tabular-nums', className)}>{standingClock(secondsLeft(until, now))}</span>;
}

function StateIcon({ id, state, className }: { id: string; state: Exclude<ComposerState, { kind: 'ready' }>; className: string }) {
  const Icon = state.kind === 'busy' ? RiLoader4Line : ICONS[state.icon];
  const spin = state.kind === 'busy' || state.icon === 'spinner';
  const glyph = <Icon aria-hidden size={18} className={cn(spin && 'motion-safe:animate-spin')} />;
  const action = state.kind === 'busy' ? undefined : state.action;
  const danger = state.kind === 'blocked' && state.tone === 'danger';
  const tip = (state.kind === 'blocked' && state.tip) || action?.label || state.words;
  if (action) {
    return (
      <Tooltip content={tip}>
        <button
          id={`${id}-state-icon`}
          type="button"
          aria-label={action.label}
          disabled={action.disabled || action.busy}
          onPointerDown={keepFocus}
          onClick={action.run}
          className={cn(className, 'disabled:opacity-50', danger && 'text-decrease')}
        >
          {glyph}
        </button>
      </Tooltip>
    );
  }
  const focusable = state.kind === 'blocked' && !!state.tip;
  return (
    <Tooltip content={tip}>
      <span id={`${id}-state-icon`} role="img" aria-label={tip} tabIndex={focusable ? 0 : undefined} className={cn(className, danger && 'text-decrease')}>
        {glyph}
      </span>
    </Tooltip>
  );
}

export function ComposerSlot({
  id,
  state,
  flash = null,
  onFlashClear,
  empty,
  count,
  countId,
  placeholder,
  className,
  slotClassName,
  sendClassName,
  actionClassName,
  fieldClassName,
  lead,
  attach,
  lists,
  field,
  send,
  replace,
  attrs
}: ComposerSlotProps) {
  const pill = useRef<HTMLDivElement | null>(null);
  const error = flash?.kind === 'error' ? flash : null;
  const confirm = flash?.kind === 'confirm';
  const disabled = fieldDisabled(state);
  const right = rightSlotOf(state, flash, empty);
  const statusId = `${id}-status`;
  const errorAt = error?.at;
  const over = countShown(count);
  const until = state.kind === 'blocked' ? state.until : undefined;

  useEffect(() => {
    if (errorAt === undefined) return;
    for (const el of pill.current?.querySelectorAll<HTMLElement>('[data-shake]') ?? []) {
      el.style.animation = 'none';
      void el.offsetWidth;
      el.style.animation = '';
    }
  }, [errorAt]);

  const fieldProps: ComposerFieldProps = {
    placeholder: placeholderOf(state, flash, placeholder),
    disabled,
    'aria-describedby': statusId,
    ...(error ? { 'data-shake': error.at } : {}),
    className: cn(
      disabled && 'bg-backgroundSecondary aria-disabled:cursor-default aria-disabled:opacity-100 bubble:bg-transparent',
      error && 'border-decrease focus:border-decrease bubble:border-transparent motion-safe:animate-shake bubble:motion-safe:animate-none',
      confirm && 'border-increase focus:border-increase bubble:border-transparent',
      (over || until !== undefined) && 'pr-12'
    )
  };

  const action = state.kind === 'prompt' || state.kind === 'blocked' ? state.action : undefined;
  const errorMark = error && (
    <Tooltip open content={error.words} id={`${id}-error-tip`}>
      <button
        id={`${id}-error`}
        type="button"
        aria-label={error.words}
        onPointerDown={keepFocus}
        onClick={() => {
          onFlashClear?.();
          error.retry?.();
        }}
        className={cn(
          sendClassName,
          'inline-flex items-center justify-center rounded-control border border-decrease bg-decrease/10 text-decrease transition-colors duration-100 hover:bg-decrease/20 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primaryBlue'
        )}
      >
        <RiErrorWarningFill aria-hidden size={18} />
      </button>
    </Tooltip>
  );
  const swapped = typeof replace === 'function' ? replace(errorMark) : replace;

  return (
    <div
      ref={pill}
      {...attrs}
      data-state={state.kind}
      data-flash={flash?.kind}
      {...(error ? { 'data-shake': error.at } : {})}
      className={cn(
        'relative',
        className,
        disabled && 'bubble:bg-backgroundSecondary',
        error && 'bubble:border-decrease bubble:focus-within:border-decrease bubble:motion-safe:animate-shake',
        error && swapped && 'motion-safe:animate-shake',
        confirm && 'bubble:border-increase bubble:focus-within:border-increase'
      )}
    >
      {lead}
      <span id={statusId} className="sr-only" aria-live="polite">
        {liveWordsOf(state, flash, count)}
      </span>
      {state.kind === 'ready' ? attach : <StateIcon id={id} state={state} className={slotClassName} />}
      {swapped ?? (
        <>
          {lists}
          <label className={cn('relative flex min-w-0 flex-1', fieldClassName)}>
            {field(fieldProps)}
            {over && (
              <span
                id={countId}
                aria-hidden
                className={cn(
                  'pointer-events-none absolute bottom-0 right-2 flex h-8 items-center text-xs tabular-nums text-textTertiary max-md:h-10',
                  count < 0 && 'font-semibold text-decrease'
                )}
              >
                {count}
              </span>
            )}
            {until !== undefined && !over && (
              <Countdown
                until={until}
                className="pointer-events-none absolute bottom-0 right-2 flex h-8 items-center text-sm font-semibold text-textPrimary max-md:h-10"
              />
            )}
          </label>
          {right === 'send' && send}
          {right === 'action' && action && (
            <Button id={`${id}-action`} variant="primary" disabled={action.disabled} onPointerDown={keepFocus} onClick={action.run} className={actionClassName}>
              {action.label}
            </Button>
          )}
          {right === 'spinner' && (
            <Tooltip content={state.kind === 'ready' ? null : state.words}>
              <Button id={`${id}-busy`} variant="primary" disabled aria-busy className={sendClassName}>
                <RiLoader4Line aria-hidden size={16} className="motion-safe:animate-spin" />
                <span className="sr-only">{state.kind === 'ready' ? '' : state.words}</span>
              </Button>
            </Tooltip>
          )}
          {right === 'error' && errorMark}
        </>
      )}
    </div>
  );
}
