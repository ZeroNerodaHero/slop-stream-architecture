import { RiDeleteBinLine, RiLockLine, RiLockUnlockLine } from '@remixicon/react';
import { atom, useAtom, useAtomValue } from 'jotai';
import { lazy, Suspense, useState } from 'react';

import { deleteMyPlaintext, dmThreadsAtom, nudgeShield, showDmNotice, toggleShield, verifyPeer } from '@/infra/atoms/dm-atoms';
import { openUnlockSheet, shieldDmsAtom, shieldStateAtom, shieldUnlockOnAtom } from '@/infra/atoms/shield-state';
import { store } from '@/infra/store';
import { Button } from '@/shared-components/Button';
import { ConfirmDialog } from '@/shared-components/ConfirmDialog';
import { Tooltip } from '@/shared-components/Tooltip';
import { cn } from '@/utils/cn';

const SafetyCodeDialog = lazy(() => import('@/shared-components/shield/SafetyCodeDialog').then((m) => ({ default: m.SafetyCodeDialog })));

const nudgeForAtom = atom<string | null>(null);
const PURGE_LABEL = 'delete my old unencrypted messages';

export function useShieldShown(name: string): boolean {
  const gate = useAtomValue(shieldDmsAtom);
  const state = useAtomValue(shieldStateAtom);
  const thread = useAtomValue(dmThreadsAtom)[name];
  return gate && state !== 'unsupported' && !!thread?.shield;
}

export function ShieldToggle({ name, className, size }: { name: string; className: string; size: number }) {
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

export function ShieldBar({ name }: { name: string }) {
  const shown = useShieldShown(name);
  const thread = useAtomValue(dmThreadsAtom)[name];
  const [nudgeFor, setNudgeFor] = useAtom(nudgeForAtom);
  const [codeOpen, setCodeOpen] = useState(false);
  const [purging, setPurging] = useState<'ask' | 'busy' | null>(null);
  const [busy, setBusy] = useState(false);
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
    <div id="friend-chat-shield-bar" data-verified={thread.verified || undefined} className="flex shrink-0 items-center gap-2 border-b border-primaryStroke px-3 py-1 text-xs text-textSecondary">
      <RiLockLine aria-hidden size={12} className="shrink-0 text-increase" />
      <span className="min-w-0 flex-1 truncate">{thread.verified ? 'private · verified' : 'private'}</span>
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
