import { RiDeleteBinLine, RiLockFill, RiLockLine, RiLockUnlockLine } from '@remixicon/react';
import { useAtomValue } from 'jotai';
import { lazy, Suspense, useState } from 'react';

import { meAtom } from '@/infra/atoms/auth-atoms';
import {
  clearDmPrompt,
  deleteMyPlaintext,
  dmThreadsAtom,
  dropShieldAsk,
  openShieldScreen,
  openShieldScreenAfterUnlock,
  setDmPrompt,
  shieldScreenAtom,
  toggleShield,
  verifyPeer
} from '@/infra/atoms/dm-atoms';
import { openShieldSetup, openUnlockSheet, shieldDmsAtom, shieldOptinAtom, shieldStateAtom, shieldUnlockOnAtom } from '@/infra/atoms/shield-state';
import { type OptinMode, optinMode } from '@/infra/shield/dm-logic';
import { store } from '@/infra/store';
import { Button } from '@/shared-components/Button';
import { ConfirmDialog } from '@/shared-components/ConfirmDialog';
import { Tooltip } from '@/shared-components/Tooltip';
import { cn } from '@/utils/cn';

const SafetyCodeDialog = lazy(() => import('@/shared-components/shield/SafetyCodeDialog').then((m) => ({ default: m.SafetyCodeDialog })));
const ShieldOptinScreen = lazy(() => import('@/shared-components/shield/ShieldOptinScreen').then((m) => ({ default: m.ShieldOptinScreen })));

const PURGE_LABEL = 'delete my old unencrypted messages';

export function useShieldShown(name: string): boolean {
  const gate = useAtomValue(shieldDmsAtom);
  const state = useAtomValue(shieldStateAtom);
  const thread = useAtomValue(dmThreadsAtom)[name];
  return gate && state !== 'unsupported' && !!thread?.shield;
}

function useOptinMode(name: string): OptinMode {
  const optin = useAtomValue(shieldOptinAtom);
  const me = useAtomValue(meAtom);
  const thread = useAtomValue(dmThreadsAtom)[name];
  return optinMode(optin, thread?.shield, me);
}

function OptinToggle({ name, className, size, mode }: { name: string; className: string; size: number; mode: Exclude<OptinMode, 'none' | 'legacy'> }) {
  const state = useAtomValue(shieldStateAtom);
  const screen = useAtomValue(shieldScreenAtom);

  function press() {
    if (mode === 'request' && state === 'off') {
      openShieldSetup();
      return;
    }
    if (mode === 'request' && state === 'locked') {
      if (!store.get(shieldUnlockOnAtom)) {
        setDmPrompt(name, 'unlock');
        return;
      }
      openShieldScreenAfterUnlock(name);
      openUnlockSheet();
      return;
    }
    openShieldScreen(name);
  }

  const label = mode === 'on' ? 'private dm on' : mode === 'request' ? 'private dm off' : 'private dm pending';
  return (
    <>
      {mode === 'on' ? (
        <Tooltip content={label}>
          <span id="friend-chat-shield" role="img" aria-label={label} data-optin={mode} className={cn(className, 'text-increase')}>
            <RiLockFill aria-hidden size={size} />
          </span>
        </Tooltip>
      ) : (
        <Tooltip content={label} hideOnPress>
          <button
            id="friend-chat-shield"
            type="button"
            aria-label={label}
            aria-haspopup="dialog"
            data-optin={mode}
            onClick={press}
            className={cn(className, mode === 'request' ? 'text-textTertiary hover:text-textPrimary' : 'relative text-textSecondary hover:text-textPrimary')}
          >
            <RiLockUnlockLine aria-hidden size={size} />
            {mode !== 'request' && (
              <span
                aria-hidden
                data-dot={mode}
                className={cn(
                  'pointer-events-none absolute h-2.5 w-2.5 border-2 border-backgroundSecondary soft:rounded-[3px] bubble:rounded-avatar',
                  size > 16 ? 'right-2.5 top-2.5' : 'right-px top-px',
                  mode === 'pending-theirs'
                    ? 'bg-caution'
                    : 'bg-backgroundSecondary after:absolute after:inset-0 after:rounded-[inherit] after:border-[1.5px] after:border-caution'
                )}
              />
            )}
          </button>
        </Tooltip>
      )}
      {screen === name && (
        <Suspense fallback={null}>
          <ShieldOptinScreen name={name} />
        </Suspense>
      )}
    </>
  );
}

export function ShieldToggle({ name, className, size }: { name: string; className: string; size: number }) {
  const mode = useOptinMode(name);
  const shown = useShieldShown(name);
  if (!shown) return null;
  if (mode !== 'none' && mode !== 'legacy') return <OptinToggle name={name} className={className} size={size} mode={mode} />;
  return <LegacyToggle name={name} className={className} size={size} />;
}

function LegacyToggle({ name, className, size }: { name: string; className: string; size: number }) {
  const shown = useShieldShown(name);
  const state = useAtomValue(shieldStateAtom);
  const thread = useAtomValue(dmThreadsAtom)[name];
  const [busy, setBusy] = useState(false);
  if (!shown || !thread?.shield) return null;
  const on = thread.shield.on;
  const label = on ? 'turn off private messages' : 'turn on private messages';

  async function flip() {
    if (state === 'off') {
      openShieldSetup();
      return;
    }
    if (state !== 'ready') {
      if (state === 'locked' && store.get(shieldUnlockOnAtom)) {
        openUnlockSheet();
        return;
      }
      setDmPrompt(name, 'unlock');
      return;
    }
    if (!on && !thread?.keys?.them) {
      setDmPrompt(name, 'nudge');
      return;
    }
    setBusy(true);
    const done = await toggleShield(name, !on);
    setBusy(false);
    if (done === 'nudge') setDmPrompt(name, 'nudge');
    else clearDmPrompt(name);
  }

  return (
    <Tooltip content={label} hideOnPress>
      <button
        id="friend-chat-shield"
        type="button"
        aria-label={label}
        aria-pressed={on}
        aria-busy={busy || undefined}
        disabled={busy}
        onClick={() => void flip()}
        className={cn(className, 'disabled:opacity-50', on ? 'text-increase' : 'text-textTertiary hover:text-textPrimary')}
      >
        {on ? <RiLockLine aria-hidden size={size} /> : <RiLockUnlockLine aria-hidden size={size} />}
      </button>
    </Tooltip>
  );
}

const BAR_BUTTON = 'h-6 px-2.5 py-0 text-xs font-medium max-md:min-h-0';

function AskCard({ name, mine }: { name: string; mine: boolean }) {
  const [busy, setBusy] = useState(false);
  return (
    <div id="friend-chat-shield-ask" data-mine={mine || undefined} className="absolute inset-x-0 top-0 bg-backgroundSecondary">
      <div className="flex h-8 items-center gap-2 border-b border-primaryBlue/20 bg-primaryBlue/[0.09] px-3 text-xs text-textPrimary">
        <RiLockLine aria-hidden size={14} className={cn('shrink-0', mine ? 'text-caution' : 'text-primaryBlue')} />
        <span className="min-w-0 flex-1 truncate">private dm pending</span>
        {mine ? (
          <Button
            id="friend-chat-shield-cancel"
            size="sm"
            className={BAR_BUTTON}
            disabled={busy}
            onClick={() => {
              setBusy(true);
              void dropShieldAsk(name, 'cancel').then(() => setBusy(false));
            }}
          >
            cancel
          </Button>
        ) : (
          <Button id="friend-chat-shield-view" size="sm" variant="primary" className={BAR_BUTTON} aria-haspopup="dialog" onClick={() => openShieldScreen(name)}>
            view
          </Button>
        )}
      </div>
    </div>
  );
}

export function ShieldAsk({ name }: { name: string }) {
  const mode = useOptinMode(name);
  const shown = useShieldShown(name);
  if (!shown || (mode !== 'pending-mine' && mode !== 'pending-theirs')) return null;
  return <AskCard name={name} mine={mode === 'pending-mine'} />;
}

export function ShieldBar({ name }: { name: string }) {
  const mode = useOptinMode(name);
  const shown = useShieldShown(name);
  if (!shown) return null;
  if (mode === 'request' || mode === 'pending-mine' || mode === 'pending-theirs') return null;
  return <PrivateBar name={name} label={mode === 'on' ? 'shielded' : 'private'} />;
}

function PrivateBar({ name, label }: { name: string; label: string }) {
  const shown = useShieldShown(name);
  const thread = useAtomValue(dmThreadsAtom)[name];
  const [codeOpen, setCodeOpen] = useState(false);
  const [purging, setPurging] = useState<'ask' | 'busy' | null>(null);
  const state = useAtomValue(shieldStateAtom);
  const unlockOn = useAtomValue(shieldUnlockOnAtom);
  if (!shown || !thread?.shield) return null;
  const them = thread.keys?.them ?? null;

  if (!thread.shield.on) return null;
  return (
    <div
      id="friend-chat-shield-bar"
      data-verified={thread.verified || undefined}
      className="flex h-8 shrink-0 items-center gap-2 border-b border-primaryStroke px-3 text-xs text-textSecondary"
    >
      <RiLockLine aria-hidden size={14} className="shrink-0 text-increase" />
      <span className="min-w-0 flex-1 truncate">{thread.verified ? `${label} · verified` : label}</span>
      <Tooltip content={PURGE_LABEL}>
        <button
          id="friend-chat-delete-plaintext"
          type="button"
          aria-label={PURGE_LABEL}
          onClick={() => setPurging('ask')}
          className="grid h-6 w-6 shrink-0 place-items-center rounded-control border border-transparent text-textTertiary hover:text-decrease focus-visible:border-primaryBlue focus-visible:outline-none"
        >
          <RiDeleteBinLine aria-hidden size={14} />
        </button>
      </Tooltip>
      {state === 'locked' && unlockOn && (
        <Button id="friend-chat-shield-unlock" size="sm" variant="outline" className={BAR_BUTTON} onClick={openUnlockSheet}>
          unlock
        </Button>
      )}
      {them && (
        <Button id="friend-chat-safety-code" size="sm" className={BAR_BUTTON} onClick={() => setCodeOpen(true)}>
          safety code
        </Button>
      )}
      {purging && (
        <ConfirmDialog
          id="friend-chat-delete-plaintext-confirm"
          title={`${PURGE_LABEL}?`}
          yes="delete"
          no="cancel"
          stayOpen
          busy={purging === 'busy'}
          onYes={() => {
            setPurging('busy');
            void deleteMyPlaintext(name).then(() => setPurging(null));
          }}
          onNo={() => setPurging(null)}
        />
      )}
      {codeOpen && them && (
        <Suspense fallback={null}>
          <SafetyCodeDialog name={name} them={them} verified={!!thread.verified} onVerify={(sure) => void verifyPeer(name, sure)} onClose={() => setCodeOpen(false)} />
        </Suspense>
      )}
    </div>
  );
}
