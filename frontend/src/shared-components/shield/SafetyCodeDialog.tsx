import { type MouseEvent, type PointerEvent, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import type { ShieldKey } from '@/infra/api';
import { shieldSigner } from '@/infra/atoms/shield-atoms';
import { b64u } from '@/infra/shield/codec';
import { qrNumeric, qrPath } from '@/infra/shield/qr';
import { safetyCode } from '@/infra/shield/safety-code';
import { Button } from '@/shared-components/Button';
import { SHEET_DIALOG, SheetGrab, useSheetBack } from '@/shared-components/MobileSheet';
import { cn } from '@/utils/cn';

interface SafetyCodeDialogProps {
  name: string;
  them: ShieldKey;
  verified: boolean;
  onVerify: (sure: boolean) => void;
  onClose: () => void;
}

export function SafetyCodeDialog(props: SafetyCodeDialogProps) {
  const anchor = useRef<HTMLSpanElement>(null);
  const [host, setHost] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => {
    setHost(anchor.current?.ownerDocument.body ?? null);
  }, []);
  return (
    <>
      <span ref={anchor} hidden />
      {host && createPortal(<CodeBox {...props} />, host)}
    </>
  );
}

function CodeBox({ name, them, verified, onVerify, onClose }: SafetyCodeDialogProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const pressedBackdrop = useRef(false);
  const code = useMemo(() => {
    const me = shieldSigner();
    if (!me) return null;
    try {
      return safetyCode({ userId: me.userId, ed25519: me.edpk, x25519: me.xpk }, { userId: them.user_id, ed25519: b64u.decode(them.ed25519), x25519: b64u.decode(them.x25519) });
    } catch {
      return null;
    }
  }, [them]);
  const [qr, setQr] = useState(false);
  const drawn = useMemo(() => {
    if (!qr || !code) return null;
    const { size, dark } = qrNumeric(code.numeric);
    return { size, path: qrPath(size, dark) };
  }, [qr, code]);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || dialog.open) return;
    dialog.showModal();
    dialog.querySelector<HTMLElement>('#safety-code-close')?.focus();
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

  return (
    <dialog
      ref={dialogRef}
      id="safety-code"
      data-sheet=""
      aria-labelledby="safety-code-title"
      onPointerDown={onPointerDown}
      onClick={onClick}
      onClose={(event) => {
        event.stopPropagation();
        onClose();
      }}
      className={cn('m-auto w-[min(420px,calc(100vw-3rem))] md:rounded-panel border border-primaryStroke bg-backgroundSecondary p-6 text-base text-textPrimary backdrop:bg-black/60', SHEET_DIALOG)}
    >
      <SheetGrab onDismiss={close} />
      <h2 id="safety-code-title" className="border-l-4 border-primaryBlue pl-3 text-xl font-semibold leading-tight">
        safety code with {name}
      </h2>
      {code ? (
        <div className="mt-5 flex flex-col items-center gap-3 text-center">
          {drawn ? (
            <svg
              id="safety-code-qr"
              role="img"
              aria-label="safety code qr"
              viewBox={`-4 -4 ${drawn.size + 8} ${drawn.size + 8}`}
              shapeRendering="crispEdges"
              className="mx-auto aspect-square w-full max-w-60 rounded-card bg-background fill-textPrimary"
            >
              <path d={drawn.path} />
            </svg>
          ) : (
            <>
              <p id="safety-code-emoji" role="img" aria-label={`safety code: ${code.emoji.join(' ')}`} className="grid grid-cols-6 gap-2 text-center text-3xl leading-none">
                {code.emoji.map((e, i) => (
                  <span key={i} aria-hidden>
                    {e}
                  </span>
                ))}
              </p>
              <p id="safety-code-digits" className="font-mono text-sm tabular-nums tracking-wide text-textSecondary">
                {code.numeric}
              </p>
            </>
          )}
          <p className="text-sm text-textSecondary">same code on both screens means safe</p>
        </div>
      ) : (
        <p className="mt-5 text-center text-sm text-textSecondary">unlock private messages first</p>
      )}
      <div className="mt-5 flex flex-wrap items-center justify-end gap-3">
        {code && (
          <Button id="safety-code-view" size="sm" aria-pressed={qr} onClick={() => setQr((q) => !q)}>
            {qr ? 'show emoji' : 'show qr'}
          </Button>
        )}
        <Button id="safety-code-close" size="sm" onClick={close}>
          close
        </Button>
        {code &&
          (verified ? (
            <Button id="safety-code-unverify" size="sm" variant="outline-danger" onClick={() => onVerify(false)}>
              not verified
            </Button>
          ) : (
            <Button
              id="safety-code-verify"
              size="sm"
              variant="outline"
              onClick={() => {
                onVerify(true);
                close();
              }}
            >
              mark verified
            </Button>
          ))}
      </div>
    </dialog>
  );
}
