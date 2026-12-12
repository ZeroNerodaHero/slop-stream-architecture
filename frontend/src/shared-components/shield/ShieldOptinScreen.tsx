import { RiShieldCheckFill, RiShieldKeyholeFill } from '@remixicon/react';
import { useAtomValue } from 'jotai';
import { useEffect, useRef, useState } from 'react';

import { meAtom } from '@/infra/atoms/auth-atoms';
import { acceptShield, askShield, closeShieldScreen, dmsAtom, dmThreadsAtom, dropShieldAsk, openShieldScreenAfterUnlock } from '@/infra/atoms/dm-atoms';
import { openShieldSetup, openUnlockSheet, shieldOptinAtom, shieldStateAtom, shieldUnlockOnAtom } from '@/infra/atoms/shield-state';
import { openUserModal } from '@/infra/atoms/user-modal-atoms';
import { OPTIN_SUBTEXT, type OptinMode, optinMode } from '@/infra/shield/dm-logic';
import { ConfirmDialog } from '@/shared-components/ConfirmDialog';
import { Face } from '@/shared-components/Face';
import { cn } from '@/utils/cn';

const ON_MOMENT_MS = 1600;

function titleOf(mode: OptinMode, name: string): string {
  if (mode === 'on') return 'shield on';
  if (mode === 'pending-mine') return `waiting for ${name}`;
  if (mode === 'pending-theirs') return `${name} wants shield`;
  return 'shield this chat';
}

type Footer = { yes: string; yesVariant: 'primary' | 'secondary'; onYes: () => void; no: string | null; onNoClick?: () => void };

export function ShieldOptinScreen({ name }: { name: string }) {
  const me = useAtomValue(meAtom);
  const optin = useAtomValue(shieldOptinAtom);
  const state = useAtomValue(shieldStateAtom);
  const unlockOn = useAtomValue(shieldUnlockOnAtom);
  const thread = useAtomValue(dmThreadsAtom)[name];
  const mode = optinMode(optin, thread?.shield, me);
  const [busy, setBusy] = useState(false);
  const opened = useRef(mode);
  const locking = useRef(false);
  const person = useAtomValue(dmsAtom).find((d) => d.name === name);
  const close = closeShieldScreen;

  useEffect(() => {
    if (mode === 'on' && locking.current) {
      const t = window.setTimeout(close, ON_MOMENT_MS);
      return () => window.clearTimeout(t);
    }
    if (mode === 'none' || mode === 'legacy' || (mode === 'on' && !locking.current)) close();
    if (mode === 'request' && (opened.current === 'pending-theirs' || opened.current === 'pending-mine') && !busy) close();
  }, [mode, busy]);

  useEffect(() => {
    if (mode === 'pending-mine' || mode === 'pending-theirs') opened.current = mode;
  }, [mode]);

  async function run(job: () => Promise<boolean>) {
    setBusy(true);
    await job();
    setBusy(false);
  }

  function toSettings() {
    close();
    openUserModal('security');
  }

  function toSetup() {
    close();
    openShieldSetup();
  }

  async function accept() {
    locking.current = true;
    setBusy(true);
    const ok = await acceptShield(name);
    if (!ok) locking.current = false;
    setBusy(false);
  }

  const decline = () => void run(() => dropShieldAsk(name, 'decline'));
  const needsSetup = state === 'off';
  const needsUnlock = state === 'locked';
  const on = mode === 'on';

  let footer: Footer = { yes: 'done', yesVariant: 'primary', onYes: close, no: null };
  if (mode === 'request' && needsSetup) footer = { yes: 'set up', yesVariant: 'primary', onYes: toSetup, no: 'not now' };
  else if (mode === 'request') footer = { yes: 'turn on', yesVariant: 'primary', onYes: () => void run(() => askShield(name)), no: 'not now' };
  else if (mode === 'pending-mine') footer = { yes: 'cancel request', yesVariant: 'secondary', onYes: () => void run(() => dropShieldAsk(name, 'cancel')), no: 'close' };
  else if (mode === 'pending-theirs' && needsSetup) footer = { yes: 'set up', yesVariant: 'primary', onYes: toSetup, no: 'decline', onNoClick: decline };
  else if (mode === 'pending-theirs' && needsUnlock)
    footer = {
      yes: 'unlock to accept',
      yesVariant: 'primary',
      onYes: () => {
        if (!unlockOn) {
          toSettings();
          return;
        }
        openShieldScreenAfterUnlock(name);
        close();
        openUnlockSheet();
      },
      no: 'decline',
      onNoClick: decline
    };
  else if (mode === 'pending-theirs') footer = { yes: 'accept', yesVariant: 'primary', onYes: () => void accept(), no: 'decline', onNoClick: decline };

  return (
    <ConfirmDialog
      id="shield-optin-screen"
      title={titleOf(mode, name)}
      closable
      stayOpen
      busy={busy}
      yes={footer.yes}
      yesVariant={footer.yesVariant}
      no={footer.no}
      onNoClick={footer.onNoClick}
      onYes={footer.onYes}
      onNo={close}
    >
      <div id="shield-optin-body" data-mode={mode} className="flex max-w-full items-center gap-3 self-center">
        <span aria-hidden className={cn('flex h-10 w-10 shrink-0 items-center justify-center', on ? 'text-increase' : 'text-primaryBlue')}>
          {on ? <RiShieldCheckFill size={40} /> : <RiShieldKeyholeFill size={40} />}
        </span>
        <div className="flex min-w-0 max-w-full flex-col items-start gap-1 text-left">
          <span id="shield-optin-peer" className="flex min-w-0 max-w-full items-center gap-2 text-sm font-semibold text-textPrimary">
            <Face name={name} version={person?.avatar ?? null} className="h-6 w-6 shrink-0 text-xs" />
            <span className="truncate">{name}</span>
          </span>
          <p id="shield-optin-sub" className="text-sm text-textSecondary">
            {OPTIN_SUBTEXT}
          </p>
        </div>
      </div>
    </ConfirmDialog>
  );
}
