import { RiCameraLine, RiKey2Line, RiLockLine } from '@remixicon/react';
import { useAtomValue } from 'jotai';
import { lazy, type MouseEvent, type PointerEvent, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { addShieldPasskey, type PasskeyUnlock, removeShieldPasskey, shieldBusyAtom, unlockPasskey } from '@/infra/atoms/shield-atoms';
import {
  closeUnlockSheet,
  loadShieldPasskeys,
  shieldLinkOnAtom,
  shieldPasskeysAtom,
  shieldPasskeysOnAtom,
  shieldStateAtom,
  unlockSheetAtom
} from '@/infra/atoms/shield-state';
import { dismissNudge, nudgeDue, PASSKEY_WORDS, type PrfSupport, prfSupport } from '@/infra/shield/passkey';
import { isPhone, probeDevice, sheetOptions } from '@/infra/shield/unlock-logic';
import { Button } from '@/shared-components/Button';
import { SHEET_DIALOG, SheetGrab, useSheetBack } from '@/shared-components/MobileSheet';
import { useStackedWindow } from '@/shared-components/useStackedWindow';
import { WordsUnlock } from '@/shared-components/shield/WordsUnlock';
import { cn } from '@/utils/cn';

const LinkReceiver = lazy(() => import('@/shared-components/shield/LinkReceiver').then((m) => ({ default: m.LinkReceiver })));

export function ShieldUnlockSheet() {
  const open = useAtomValue(unlockSheetAtom);
  const anchor = useRef<HTMLSpanElement>(null);
  const [host, setHost] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => {
    setHost(anchor.current?.ownerDocument.body ?? null);
  }, []);
  return (
    <>
      <span ref={anchor} hidden />
      {open && host && createPortal(<Sheet />, host)}
    </>
  );
}

function Sheet() {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const pressedBackdrop = useRef(false);
  const state = useAtomValue(shieldStateAtom);
  const busy = useAtomValue(shieldBusyAtom);
  const passkeysOn = useAtomValue(shieldPasskeysOnAtom);
  const linkOn = useAtomValue(shieldLinkOnAtom);
  const passkeys = useAtomValue(shieldPasskeysAtom);
  const phone = useMemo(() => isPhone(probeDevice()), []);
  const [probed, setSupport] = useState<PrfSupport | null>(null);
  const support = passkeysOn ? probed : 'no';
  const [words, setWords] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [said, setSaid] = useState<{ result: PasskeyUnlock; cred: string | null } | null>(null);
  const [nudge, setNudge] = useState<'ask' | 'busy' | PasskeyUnlock | null>(null);
  const tried = useRef<string | null>(null);
  const nudgeWanted = useRef(false);

  useStackedWindow(dialogRef, 'shield-unlock');

  useEffect(() => {
    let live = true;
    if (passkeysOn) {
      void prfSupport().then((s) => live && setSupport(s));
      void loadShieldPasskeys();
    }
    return () => {
      live = false;
    };
  }, [passkeysOn]);

  useEffect(() => {
    nudgeWanted.current = passkeysOn && support === 'maybe' && passkeys !== null && passkeys.length === 0 && nudgeDue();
  }, [passkeysOn, support, passkeys]);

  useEffect(() => {
    if (state !== 'ready' || nudge || scanning) return;
    if (tried.current && nudgeWanted.current) setNudge('ask');
    else closeUnlockSheet();
  }, [state, nudge, scanning]);

  useEffect(
    () => () => {
      tried.current = null;
    },
    []
  );

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || dialog.open) return;
    dialog.showModal();
    dialog.querySelector<HTMLElement>('[data-first]')?.focus();
    return () => {
      if (dialog.open) dialog.close();
    };
  }, []);

  const close = () => dialogRef.current?.close();
  useSheetBack(close);
  const onPointerDown = (e: PointerEvent<HTMLDialogElement>) => {
    pressedBackdrop.current = e.target === e.currentTarget;
  };
  const onClick = (e: MouseEvent<HTMLDialogElement>) => {
    if (pressedBackdrop.current && e.target === e.currentTarget) close();
  };

  const options = sheetOptions({ phone, passkeysOn, passkeyShown: support === 'maybe', linkOn });
  const none = passkeys !== null && passkeys.length === 0;

  async function tap() {
    setSaid(null);
    const out = await unlockPasskey();
    setSaid(out.result === 'ok' || out.result === 'cancelled' ? null : out);
  }

  async function turnOn() {
    setNudge('busy');
    const result = await addShieldPasskey(tried.current ?? undefined);
    tried.current = null;
    if (result === 'ok') closeUnlockSheet();
    else setNudge(result === 'cancelled' ? 'ask' : result);
  }

  const stuck = said && (said.result === 'stale' || said.result === 'gcm') && said.cred;

  return (
    <dialog
      ref={dialogRef}
      id="shield-unlock-sheet"
      data-sheet=""
      data-phone={phone || undefined}
      aria-labelledby="shield-unlock-title"
      onPointerDown={onPointerDown}
      onClick={onClick}
      onClose={(event) => {
        event.stopPropagation();
        tried.current = null;
        closeUnlockSheet();
      }}
      className={cn('m-auto w-[min(420px,calc(100vw-3rem))] md:rounded-panel border border-primaryStroke bg-backgroundSecondary p-6 text-base text-textPrimary backdrop:bg-black/60', SHEET_DIALOG)}
    >
      <SheetGrab onDismiss={close} />
      <h2 id="shield-unlock-title" className="flex items-center gap-2 border-l-4 border-primaryBlue pl-3 text-xl font-semibold leading-tight">
        <RiLockLine aria-hidden size={20} />
        {nudge ? 'skip the words next time' : 'unlock private messages'}
      </h2>
      {scanning ? (
        <div className="mt-4 flex flex-col gap-2">
          <Suspense fallback={null}>
            <LinkReceiver entry={null} onDone={closeUnlockSheet} />
          </Suspense>
          {state !== 'ready' && (
            <Button id="shield-sheet-back" size="sm" className="self-start" onClick={() => setScanning(false)}>
              back
            </Button>
          )}
        </div>
      ) : nudge ? (
        <div className="mt-4 flex flex-col gap-2">
          <Button id="shield-nudge-on" data-first variant="primary" className="w-full max-md:min-h-12" disabled={nudge === 'busy'} onClick={() => void turnOn()}>
            turn on passkey unlock
          </Button>
          <Button
            id="shield-nudge-later"
            size="sm"
            onClick={() => {
              dismissNudge();
              closeUnlockSheet();
            }}
          >
            not now
          </Button>
          {nudge !== 'ask' && nudge !== 'busy' && (
            <p id="shield-nudge-status" role="status" className="text-sm text-textSecondary">
              {PASSKEY_WORDS[nudge === 'ok' ? 'cancelled' : nudge]}
            </p>
          )}
        </div>
      ) : (
        <div className="mt-4 flex flex-col gap-2">
          {options.map((option, i) => {
            if (option === 'passkey')
              return (
                <Button
                  key={option}
                  id="shield-sheet-passkey"
                  data-first={i === 0 || undefined}
                  variant="primary"
                  className="w-full max-md:min-h-12"
                  disabled={busy || none || passkeys === null}
                  onClick={() => void tap()}
                >
                  <span className="flex items-center justify-center gap-2">
                    <RiKey2Line aria-hidden size={18} />
                    {none ? 'no passkey yet' : 'unlock with passkey'}
                  </span>
                </Button>
              );
            if (option === 'scan')
              return (
                <div key={option} className="flex flex-col gap-1">
                  <Button
                    id="shield-sheet-scan"
                    data-first={i === 0 || undefined}
                    variant={none || !options.includes('passkey') ? 'primary' : 'secondary'}
                    className="w-full max-md:min-h-12"
                    aria-describedby="shield-sheet-scan-hint"
                    onClick={() => setScanning(true)}
                  >
                    <span className="flex items-center justify-center gap-2">
                      <RiCameraLine aria-hidden size={18} />
                      scan qr code
                    </span>
                  </Button>
                  <p id="shield-sheet-scan-hint" className="text-xs text-textTertiary">
                    on your computer: settings, link a phone
                  </p>
                </div>
              );
            return words ? (
              <WordsUnlock
                key={option}
                idPrefix="shield-sheet"
                hint="enter the 12 words from your recovery kit"
                onTry={(phrase) => {
                  tried.current = phrase;
                }}
              />
            ) : (
              <Button key={option} id="shield-sheet-words" data-first={i === 0 || undefined} size="sm" className="self-start" onClick={() => setWords(true)}>
                {phone ? 'enter 12 words' : 'use your recovery kit (12 words)'}
              </Button>
            );
          })}
          {said && (
            <p id="shield-sheet-status" role="status" className="text-sm text-textSecondary">
              {PASSKEY_WORDS[said.result === 'ok' ? 'cancelled' : said.result]}
            </p>
          )}
          {stuck && (
            <div className="flex flex-wrap gap-1.5">
              <Button
                id="shield-sheet-remove"
                size="sm"
                variant="outline-danger"
                disabled={busy}
                onClick={() => void removeShieldPasskey(said.cred ?? '').then(() => setSaid(null))}
              >
                remove it
              </Button>
              {!words && (
                <Button size="sm" onClick={() => setWords(true)}>
                  use 12 words
                </Button>
              )}
            </div>
          )}
          <div className="mt-2 flex justify-end">
            <Button id="shield-sheet-close" size="sm" onClick={close}>
              close
            </Button>
          </div>
        </div>
      )}
    </dialog>
  );
}
