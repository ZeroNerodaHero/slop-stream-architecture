import { RiCameraLine, RiCloseLine, RiFingerprintLine, RiKey2Line, RiLockLine } from '@remixicon/react';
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
  shieldUnlockOnAtom,
  unlockSheetAtom
} from '@/infra/atoms/shield-state';
import { dismissNudge, nudgeDue, PASSKEY_WORDS, type PrfSupport, prfSupport } from '@/infra/shield/passkey';
import { isPhone, probeDevice, sheetOptions, type UnlockOption } from '@/infra/shield/unlock-logic';
import { TOOL } from '@/shared-components/about/BlockTools';
import { Button } from '@/shared-components/Button';
import { focusOnOpen, SHEET_DIALOG, SheetGrab, useSheetBack } from '@/shared-components/MobileSheet';
import { useStackedWindow } from '@/shared-components/useStackedWindow';
import { PasskeyUnsupported } from '@/shared-components/shield/PasskeyUnsupported';
import { WordsUnlock } from '@/shared-components/shield/WordsUnlock';
import { cn } from '@/utils/cn';

const LinkReceiver = lazy(() => import('@/shared-components/shield/LinkReceiver').then((m) => ({ default: m.LinkReceiver })));

const CORNER = 'absolute size-5 border-current';
const CORNERS = [
  'left-0 top-0 rounded-tl-[min(var(--r-control),10px)] border-l-[3px] border-t-[3px]',
  'right-0 top-0 rounded-tr-[min(var(--r-control),10px)] border-r-[3px] border-t-[3px]',
  'bottom-0 right-0 rounded-br-[min(var(--r-control),10px)] border-b-[3px] border-r-[3px]',
  'bottom-0 left-0 rounded-bl-[min(var(--r-control),10px)] border-b-[3px] border-l-[3px]'
];

function UnlockHero() {
  return (
    <span aria-hidden className="relative flex size-[72px] shrink-0 items-center justify-center text-primaryBlue">
      {CORNERS.map((corner) => (
        <span key={corner} className={cn(CORNER, corner)} />
      ))}
      <RiFingerprintLine size={40} />
    </span>
  );
}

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
  const unlockOn = useAtomValue(shieldUnlockOnAtom);
  const linkOn = useAtomValue(shieldLinkOnAtom);
  const passkeys = useAtomValue(shieldPasskeysAtom);
  const phone = useMemo(() => isPhone(probeDevice()), []);
  const [probed, setSupport] = useState<PrfSupport | null>(null);
  const support = passkeysOn ? probed : 'no';
  const [words, setWords] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [said, setSaid] = useState<{ result: PasskeyUnlock; cred: string | null } | null>(null);
  const [nudge, setNudge] = useState<'ask' | 'busy' | PasskeyUnlock | null>(null);
  const [nope, setNope] = useState(false);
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
    focusOnOpen(dialog, '[data-first]');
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

  const options = unlockOn ? sheetOptions({ phone, passkeysOn, passkeyShown: support === 'maybe', linkOn }) : (['words'] satisfies UnlockOption[]);
  const hasPasskey = options.includes('passkey') && passkeys !== null && passkeys.length > 0;
  const pending = passkeysOn && unlockOn && (support === null || (support === 'maybe' && passkeys === null));
  const view = pending ? 'pending' : hasPasskey ? 'passkey' : 'words';

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog?.open && view !== 'pending') focusOnOpen(dialog, '[data-first]');
  }, [view]);

  async function tap() {
    setSaid(null);
    const out = await unlockPasskey();
    if (out.result === 'unsupported') setNope(true);
    setSaid(out.result === 'ok' || out.result === 'cancelled' || out.result === 'unsupported' ? null : out);
  }

  async function turnOn() {
    setNudge('busy');
    const result = await addShieldPasskey(tried.current ?? undefined);
    tried.current = null;
    if (result === 'ok') closeUnlockSheet();
    else if (result === 'unsupported') {
      setNope(true);
      setNudge('ask');
    } else setNudge(result === 'cancelled' ? 'ask' : result);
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
      className={cn('m-auto w-[min(27rem,calc(100vw-3rem))] md:rounded-panel border border-primaryStroke bg-backgroundSecondary p-5 text-base text-textPrimary backdrop:bg-black/60', SHEET_DIALOG)}
    >
      <SheetGrab onDismiss={close} />
      <h2 id="shield-unlock-title" className="flex items-center gap-2 border-l-4 border-primaryBlue pl-3 pr-10 text-xl font-semibold leading-tight">
        <RiLockLine aria-hidden size={20} />
        {nudge ? 'skip the words next time' : 'unlock private messages'}
      </h2>
      <button id="shield-sheet-close" type="button" aria-label="close" onClick={close} className={cn(TOOL, 'absolute right-3.5 top-3.5')}>
        <RiCloseLine size={14} aria-hidden />
      </button>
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
            if (option === 'passkey') return null;
            if (option === 'scan')
              return (
                <div key={option} className="flex flex-col gap-1">
                  <Button
                    id="shield-sheet-scan"
                    data-first={i === 0 || undefined}
                    variant={view === 'passkey' ? 'secondary' : 'primary'}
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
            const centered = view === 'passkey' && !words;
            const passkey = (
              <Button
                id="shield-sheet-passkey"
                data-first={options[0] === 'passkey' || undefined}
                variant="primary"
                className="w-full max-md:min-h-12"
                disabled={busy}
                onClick={() => void tap()}
              >
                <span className="flex items-center justify-center gap-2">
                  <RiKey2Line aria-hidden size={18} />
                  unlock with passkey
                </span>
              </Button>
            );
            return (
              <div key={option} id="shield-sheet-words-slot" className="grid">
                <div
                  className={cn('col-start-1 row-start-1 flex min-w-0 flex-col gap-2', centered && 'invisible')}
                  inert={centered || undefined}
                  aria-hidden={centered || undefined}
                >
                  {view === 'passkey' && (words ? passkey : <div className="h-[50px]" />)}
                  <WordsUnlock
                    idPrefix="shield-sheet"
                    hidden={view === 'pending' || centered}
                    first={view === 'words' && options[0] === 'words'}
                    onTry={(phrase) => {
                      tried.current = phrase;
                    }}
                  />
                </div>
                {centered && (
                  <div className="col-start-1 row-start-1 flex min-w-0 flex-col items-center gap-4 self-center">
                    <UnlockHero />
                    <div className="flex w-full flex-col items-center gap-1">
                      {passkey}
                      <button
                        id="shield-sheet-words"
                        type="button"
                        className="rounded-control px-2 py-1 text-sm text-textSecondary underline-offset-2 hover:text-textPrimary hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primaryBlue max-md:min-h-11"
                        onClick={() => {
                          setWords(true);
                          requestAnimationFrame(() => dialogRef.current?.querySelector<HTMLElement>('#shield-sheet-word-1')?.focus());
                        }}
                      >
                        use recovery words
                      </button>
                    </div>
                  </div>
                )}
              </div>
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
            </div>
          )}
        </div>
      )}
      {nope && <PasskeyUnsupported id="shield-passkey-unsupported" onClose={() => setNope(false)} />}
    </dialog>
  );
}
