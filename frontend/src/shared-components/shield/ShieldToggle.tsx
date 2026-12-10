import { RiDeleteBinLine, RiLockLine, RiLockUnlockLine } from '@remixicon/react';
import { atom, useAtom, useAtomValue } from 'jotai';
import { lazy, Suspense, useState } from 'react';

import { meAtom } from '@/infra/atoms/auth-atoms';
import {
  deleteMyPlaintext,
  dmThreadsAtom,
  dropShieldAsk,
  nudgeShield,
  openShieldScreen,
  openShieldScreenAfterUnlock,
  shieldScreenAtom,
  showDmNotice,
  toggleShield,
  verifyPeer
} from '@/infra/atoms/dm-atoms';
import { openUnlockSheet, shieldDmsAtom, shieldOptinAtom, shieldStateAtom, shieldUnlockOnAtom } from '@/infra/atoms/shield-state';
import { type OptinMode, optinMode } from '@/infra/shield/dm-logic';
import { store } from '@/infra/store';
import { Button } from '@/shared-components/Button';
import { ConfirmDialog } from '@/shared-components/ConfirmDialog';
import { Tooltip } from '@/shared-components/Tooltip';
import { cn } from '@/utils/cn';

const SafetyCodeDialog = lazy(() => import('@/shared-components/shield/SafetyCodeDialog').then((m) => ({ default: m.SafetyCodeDialog })));
const ShieldOptinScreen = lazy(() => import('@/shared-components/shield/ShieldOptinScreen').then((m) => ({ default: m.ShieldOptinScreen })));

const nudgeForAtom = atom<string | null>(null);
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
      showDmNotice('set up private messages in settings');
      return;
    }
    if (mode === 'request' && state === 'locked') {
      if (!store.get(shieldUnlockOnAtom)) {
        showDmNotice('unlock private messages first');
        return;
      }
      openShieldScreenAfterUnlock(name);
      openUnlockSheet();
      return;
    }
    openShieldScreen(name);
  }

  const label = mode === 'on' ? 'shield on' : mode === 'pending-mine' ? `waiting for ${name}` : mode === 'pending-theirs' ? `${name} wants shield` : 'turn on shield';
  return (
    <>
      {mode === 'on' ? (
        <Tooltip content={label}>
          <span id="friend-chat-shield" role="img" aria-label={label} data-optin={mode} className={cn(className, 'text-increase')}>
            <RiLockLine aria-hidden size={size} />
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
            className={cn(
              className,
              mode === 'pending-mine' ? 'text-caution' : mode === 'pending-theirs' ? 'text-primaryBlue' : 'text-textTertiary hover:text-textPrimary'
            )}
          >
            {mode === 'request' ? (
              <RiLockUnlockLine aria-hidden size={size} />
            ) : (
              <RiLockLine aria-hidden size={size} className={mode === 'pending-mine' ? 'motion-safe:animate-pulse' : undefined} />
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
  const [, setNudgeFor] = useAtom(nudgeForAtom);
  const [busy, setBusy] = useState(false);
  if (!shown || !thread?.shield) return null;
  const on = thread.shield.on;
  const label = on ? 'turn off private messages' : 'turn on private messages';

  async function flip() {
    if (state === 'off') {
      showDmNotice('set up private messages in settings');
      return;
    }
    if (state !== 'ready') {
      if (state === 'locked' && store.get(shieldUnlockOnAtom)) {
        openUnlockSheet();
        return;
      }
      showDmNotice('unlock private messages first');
      return;
    }
    if (!on && !thread?.keys?.them) {
      setNudgeFor(name);
      return;
    }
    setBusy(true);
    const done = await toggleShield(name, !on);
    setBusy(false);
    setNudgeFor(done === 'nudge' ? name : null);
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

function AskCard({ name, mine }: { name: string; mine: boolean }) {
  const [busy, setBusy] = useState(false);
  return (
    <div
      id="friend-chat-shield-ask"
      data-mine={mine || undefined}
      className="flex shrink-0 flex-wrap items-center gap-2 border-b border-primaryStroke px-3 py-1.5 text-xs text-textSecondary"
    >
      <RiLockLine aria-hidden size={12} className={cn('shrink-0', mine ? 'text-caution' : 'text-primaryBlue')} />
      <span className="min-w-0 flex-1 truncate">{mine ? `waiting for ${name}` : `${name} wants shield`}</span>
      {mine ? (
        <Button
          id="friend-chat-shield-cancel"
          size="sm"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            void dropShieldAsk(name, 'cancel').then(() => setBusy(false));
          }}
        >
          cancel
        </Button>
      ) : (
        <Button id="friend-chat-shield-view" size="sm" variant="outline" aria-haspopup="dialog" onClick={() => openShieldScreen(name)}>
          view
        </Button>
      )}
    </div>
  );
}

export function ShieldBar({ name }: { name: string }) {
  const mode = useOptinMode(name);
  const shown = useShieldShown(name);
  if (!shown) return null;
  if (mode === 'pending-mine' || mode === 'pending-theirs') return <AskCard name={name} mine={mode === 'pending-mine'} />;
  if (mode === 'request') return null;
  return <PrivateBar name={name} label={mode === 'on' ? 'shielded' : 'private'} />;
}

function PrivateBar({ name, label }: { name: string; label: string }) {
  const shown = useShieldShown(name);
  const thread = useAtomValue(dmThreadsAtom)[name];
  const [nudgeFor, setNudgeFor] = useAtom(nudgeForAtom);
  const [codeOpen, setCodeOpen] = useState(false);
  const [purging, setPurging] = useState<'ask' | 'busy' | null>(null);
  const [busy, setBusy] = useState(false);
  const state = useAtomValue(shieldStateAtom);
  const unlockOn = useAtomValue(shieldUnlockOnAtom);
  if (!shown || !thread?.shield) return null;
  const them = thread.keys?.them ?? null;

  if (nudgeFor === name && !thread.shield.on) {
    return (
      <div id="friend-chat-shield-nudge" className="flex shrink-0 flex-wrap items-center gap-2 border-b border-primaryStroke px-3 py-1.5 text-xs text-textSecondary">
        <span className="min-w-0 flex-1">{name} hasn&apos;t set up private messages</span>
        <Button
          id="friend-chat-nudge"
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            void nudgeShield(name).then((ok) => {
              setBusy(false);
              if (ok) setNudgeFor(null);
            });
          }}
        >
          nudge
        </Button>
        <Button id="friend-chat-nudge-cancel" size="sm" onClick={() => setNudgeFor(null)}>
          not now
        </Button>
      </div>
    );
  }

  if (!thread.shield.on) return null;
  return (
    <div
      id="friend-chat-shield-bar"
      data-verified={thread.verified || undefined}
      className="flex shrink-0 items-center gap-2 border-b border-primaryStroke px-3 py-1 text-xs text-textSecondary"
    >
      <RiLockLine aria-hidden size={12} className="shrink-0 text-increase" />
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
        <Button id="friend-chat-shield-unlock" size="sm" variant="outline" onClick={openUnlockSheet}>
          unlock
        </Button>
      )}
      {them && (
        <Button id="friend-chat-safety-code" size="sm" onClick={() => setCodeOpen(true)}>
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
