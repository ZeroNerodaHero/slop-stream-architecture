import './shield-optin.css';

import { RiShieldCheckFill, RiShieldKeyholeFill } from '@remixicon/react';
import { useAtomValue } from 'jotai';
import { type MouseEvent, type PointerEvent, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { meAtom } from '@/infra/atoms/auth-atoms';
import { acceptShield, askShield, closeShieldScreen, dmNoticeAtom, dmsAtom, dmThreadsAtom, dropShieldAsk, openShieldScreenAfterUnlock } from '@/infra/atoms/dm-atoms';
import { openShieldSetup, openUnlockSheet, shieldOptinAtom, shieldStateAtom, shieldUnlockOnAtom } from '@/infra/atoms/shield-state';
import { openUserModal } from '@/infra/atoms/user-modal-atoms';
import { OPTIN_SUBTEXT, type OptinMode, optinMode } from '@/infra/shield/dm-logic';
import { Button } from '@/shared-components/Button';
import { Face } from '@/shared-components/Face';
import { useSheetBack } from '@/shared-components/MobileSheet';
import { useStackedWindow } from '@/shared-components/useStackedWindow';
import { cn } from '@/utils/cn';

const ON_MOMENT_MS = 1600;

export function ShieldOptinScreen({ name }: { name: string }) {
  const anchor = useRef<HTMLSpanElement>(null);
  const [host, setHost] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => {
    setHost(anchor.current?.ownerDocument.body ?? null);
  }, []);
  return (
    <>
      <span ref={anchor} hidden />
      {host && createPortal(<Screen name={name} />, host)}
    </>
  );
}

function titleOf(mode: OptinMode, name: string): string {
  if (mode === 'on') return 'shield on';
  if (mode === 'pending-mine') return `waiting for ${name}`;
  if (mode === 'pending-theirs') return `${name} wants shield`;
  return 'shield this chat';
}

function Screen({ name }: { name: string }) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const pressedBackdrop = useRef(false);
  const me = useAtomValue(meAtom);
  const optin = useAtomValue(shieldOptinAtom);
  const state = useAtomValue(shieldStateAtom);
  const unlockOn = useAtomValue(shieldUnlockOnAtom);
  const notice = useAtomValue(dmNoticeAtom);
  const thread = useAtomValue(dmThreadsAtom)[name];
  const mode = optinMode(optin, thread?.shield, me);
  const [busy, setBusy] = useState(false);
  const opened = useRef(mode);
  const locking = useRef(false);
  const person = useAtomValue(dmsAtom).find((d) => d.name === name);

  useStackedWindow(dialogRef, 'shield-optin');

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || dialog.open) return;
    dialog.showModal();
    dialog.querySelector<HTMLElement>('[data-first]')?.focus();
    return () => {
      if (dialog.open) dialog.close();
    };
  }, []);

  useEffect(() => {
    if (mode === 'on' && locking.current) {
      const t = window.setTimeout(() => dialogRef.current?.close(), ON_MOMENT_MS);
      return () => window.clearTimeout(t);
    }
    if (mode === 'none' || mode === 'legacy' || (mode === 'on' && !locking.current)) dialogRef.current?.close();
    if (mode === 'request' && (opened.current === 'pending-theirs' || opened.current === 'pending-mine') && !busy) dialogRef.current?.close();
  }, [mode, busy]);

  useEffect(() => {
    if (mode === 'pending-mine' || mode === 'pending-theirs') opened.current = mode;
  }, [mode]);

  const close = () => dialogRef.current?.close();
  useSheetBack(close);
  const onPointerDown = (e: PointerEvent<HTMLDialogElement>) => {
    pressedBackdrop.current = e.target === e.currentTarget;
  };
  const onClick = (e: MouseEvent<HTMLDialogElement>) => {
    if (pressedBackdrop.current && e.target === e.currentTarget && !locking.current) close();
  };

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

  const needsSetup = state === 'off';
  const needsUnlock = state === 'locked';
  const title = titleOf(mode, name);
  const on = mode === 'on';

  let actions: ReactNode = null;
  if (mode === 'request' && needsSetup) {
    actions = (
      <>
        <p className="shield-optin-hint">set up private messages first</p>
        <Button id="shield-optin-setup" data-first variant="primary" className="w-full max-md:min-h-12" onClick={toSetup}>
          set up
        </Button>
        <Button id="shield-optin-close" className="w-full max-md:min-h-12" onClick={close}>
          not now
        </Button>
      </>
    );
  } else if (mode === 'request') {
    actions = (
      <>
        <Button
          id="shield-optin-ask"
          data-first
          variant="primary"
          className="w-full max-md:min-h-12"
          disabled={busy}
          aria-busy={busy || undefined}
          onClick={() => void run(() => askShield(name))}
        >
          turn on
        </Button>
        <Button id="shield-optin-close" className="w-full max-md:min-h-12" disabled={busy} onClick={close}>
          not now
        </Button>
      </>
    );
  } else if (mode === 'pending-mine') {
    actions = (
      <>
        <Button
          id="shield-optin-cancel"
          data-first
          className="w-full max-md:min-h-12"
          disabled={busy}
          aria-busy={busy || undefined}
          onClick={() => void run(() => dropShieldAsk(name, 'cancel'))}
        >
          cancel request
        </Button>
        <Button id="shield-optin-close" className="w-full max-md:min-h-12" onClick={close}>
          close
        </Button>
      </>
    );
  } else if (mode === 'pending-theirs' && needsSetup) {
    actions = (
      <>
        <p className="shield-optin-hint">set up private messages first</p>
        <Button id="shield-optin-setup" data-first variant="primary" className="w-full max-md:min-h-12" onClick={toSetup}>
          set up
        </Button>
        <Button id="shield-optin-decline" className="w-full max-md:min-h-12" disabled={busy} onClick={() => void run(() => dropShieldAsk(name, 'decline'))}>
          decline
        </Button>
      </>
    );
  } else if (mode === 'pending-theirs' && needsUnlock) {
    actions = (
      <>
        <Button
          id="shield-optin-unlock"
          data-first
          variant="primary"
          className="w-full max-md:min-h-12"
          onClick={() => {
            if (!unlockOn) {
              toSettings();
              return;
            }
            openShieldScreenAfterUnlock(name);
            close();
            openUnlockSheet();
          }}
        >
          unlock to accept
        </Button>
        <Button id="shield-optin-decline" className="w-full max-md:min-h-12" disabled={busy} onClick={() => void run(() => dropShieldAsk(name, 'decline'))}>
          decline
        </Button>
      </>
    );
  } else if (mode === 'pending-theirs') {
    actions = (
      <>
        <Button
          id="shield-optin-accept"
          data-first
          variant="primary"
          className="w-full max-md:min-h-12"
          disabled={busy || state !== 'ready'}
          aria-busy={busy || undefined}
          onClick={() => void accept()}
        >
          accept
        </Button>
        <Button id="shield-optin-decline" className="w-full max-md:min-h-12" disabled={busy} onClick={() => void run(() => dropShieldAsk(name, 'decline'))}>
          decline
        </Button>
      </>
    );
  }

  return (
    <dialog
      ref={dialogRef}
      id="shield-optin-screen"
      data-mode={mode}
      aria-labelledby="shield-optin-title"
      aria-describedby="shield-optin-sub"
      onPointerDown={onPointerDown}
      onClick={onClick}
      onCancel={(event) => {
        if (locking.current) event.preventDefault();
      }}
      onClose={(event) => {
        event.stopPropagation();
        closeShieldScreen();
      }}
      className="shield-optin"
    >
      <div className="shield-optin-glow" aria-hidden />
      <div className="shield-optin-body">
        <div className="shield-optin-top">
          <div className={cn('shield-optin-mark', on && 'shield-optin-mark-on')} aria-hidden>
            {on ? <RiShieldCheckFill size={88} /> : <RiShieldKeyholeFill size={88} />}
          </div>
          <h2 id="shield-optin-title" className="shield-optin-title">
            {title}
          </h2>
          <span className="shield-optin-peer">
            <Face name={name} version={person?.avatar ?? null} className="h-6 w-6 text-xs" />
            <span className="truncate">{name}</span>
          </span>
          <p id="shield-optin-sub" className="shield-optin-sub">
            {OPTIN_SUBTEXT}
          </p>
        </div>
        <div className="shield-optin-actions">
          {notice && !on && (
            <p id="shield-optin-status" role="status" className="shield-optin-hint">
              {notice}
            </p>
          )}
          {actions}
        </div>
      </div>
    </dialog>
  );
}
