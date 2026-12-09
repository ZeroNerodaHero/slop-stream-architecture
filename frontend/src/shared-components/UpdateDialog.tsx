import { RiDownload2Line, RiErrorWarningLine, RiInstallLine, RiRestartLine } from '@remixicon/react';
import { type KeyboardEvent, type MouseEvent, type PointerEvent, type SyntheticEvent, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { downloadPercent, downloadShare, type InstallStep, sizeText } from '@/infra/update-check';
import { Button } from '@/shared-components/Button';
import { useSheetBack } from '@/shared-components/MobileSheet';
import { cn } from '@/utils/cn';

export type UpdateView = InstallStep | { phase: 'failed' };

interface UpdateDialogProps {
  version: string;
  view: UpdateView;
  onRetry: () => void;
  onClose: () => void;
}

const ID = 'update-dialog';

const LABEL: Record<UpdateView['phase'], string> = {
  downloading: 'downloading',
  installing: 'installing',
  restarting: 'restarting',
  failed: 'the update did not install'
};

const NOTE: Partial<Record<UpdateView['phase'], string>> = {
  installing: 'almost done',
  restarting: 'see you in a sec'
};

const R = 21;
const C = 2 * Math.PI * R;
const RING = { cx: 24, cy: 24, r: R, fill: 'none', strokeWidth: 3 };

const ICON = {
  downloading: RiDownload2Line,
  installing: RiInstallLine,
  restarting: RiRestartLine,
  failed: RiErrorWarningLine
};

export function UpdateDialog(props: UpdateDialogProps) {
  const anchor = useRef<HTMLSpanElement>(null);
  const [host, setHost] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => {
    setHost(anchor.current?.ownerDocument.body ?? null);
  }, []);
  return (
    <>
      <span ref={anchor} hidden />
      {host && createPortal(<UpdateBox {...props} />, host)}
    </>
  );
}

function useCountUp(target: number): number {
  const [shown, setShown] = useState(0);
  const at = useRef(0);
  useEffect(() => {
    const ms = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 450;
    const from = at.current;
    const start = performance.now();
    let frame = 0;
    const tick = (now: number) => {
      const k = ms === 0 ? 1 : Math.min(1, (now - start) / ms);
      at.current = from + (target - from) * (1 - (1 - k) ** 3);
      setShown(at.current);
      if (k < 1) frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [target]);
  return Math.floor(shown);
}

function UpdateBox({ version, view, onRetry, onClose }: UpdateDialogProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const pressedBackdrop = useRef(false);
  const gone = useRef(false);
  const failed = view.phase === 'failed';
  const locked = useRef(!failed);
  useLayoutEffect(() => {
    locked.current = !failed;
  });

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || dialog.open) return;
    gone.current = false;
    dialog.showModal();
    return () => {
      gone.current = true;
      if (dialog.open) dialog.close();
    };
  }, []);

  useEffect(() => {
    if (failed) dialogRef.current?.querySelector<HTMLElement>(`#${ID}-retry`)?.focus();
  }, [failed]);

  const close = () => {
    if (!locked.current) dialogRef.current?.close();
  };
  useSheetBack(close, failed);

  const onCancel = (e: SyntheticEvent<HTMLDialogElement>) => {
    if (locked.current) e.preventDefault();
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDialogElement>) => {
    if (e.key === 'Escape' && locked.current) e.preventDefault();
  };
  const onPointerDown = (e: PointerEvent<HTMLDialogElement>) => {
    pressedBackdrop.current = e.target === e.currentTarget;
  };
  const onClick = (e: MouseEvent<HTMLDialogElement>) => {
    if (pressedBackdrop.current && e.target === e.currentTarget) close();
  };

  const Icon = ICON[view.phase];
  const percent = view.phase === 'downloading' ? downloadPercent(view.done, view.total) : null;
  const share = view.phase === 'downloading' ? downloadShare(view.done, view.total) : view.phase === 'failed' ? null : 1;
  const sweeping = view.phase === 'downloading' && share === null;
  const size = view.phase === 'downloading' ? sizeText(view.done, view.total) : null;
  const shownPercent = useCountUp(percent ?? 0);
  const ring = share ?? (failed ? 1 : 0);

  return (
    <dialog
      ref={dialogRef}
      id={ID}
      data-phase={view.phase}
      aria-labelledby={`${ID}-title`}
      aria-describedby={`${ID}-status`}
      aria-busy={!failed}
      onPointerDown={onPointerDown}
      onClick={onClick}
      onCancel={onCancel}
      onKeyDown={onKeyDown}
      onClose={(event) => {
        event.stopPropagation();
        if (gone.current) return;
        if (locked.current) dialogRef.current?.showModal();
        else onClose();
      }}
      className="m-auto w-[min(380px,calc(100vw-2rem))] rounded-panel border border-primaryStroke bg-backgroundSecondary p-6 font-sans text-base text-textPrimary outline-none backdrop:bg-black/70 backdrop:backdrop-blur-sm motion-safe:animate-update-in"
    >
      <div className="flex items-center gap-3">
        <span aria-hidden className={cn('relative flex h-12 w-12 shrink-0 items-center justify-center', failed && 'motion-safe:animate-shake')}>
          <svg viewBox="0 0 48 48" className="absolute inset-0 h-full w-full -rotate-90">
            <circle {...RING} className="stroke-backgroundTertiary" />
            {!sweeping && (
              <circle
                {...RING}
                strokeLinecap="round"
                strokeDasharray={C}
                strokeDashoffset={C * (1 - ring)}
                className={cn(
                  'transition-[stroke-dashoffset,stroke] duration-500 ease-out motion-reduce:transition-none',
                  failed ? 'stroke-decrease' : 'stroke-primaryBlue',
                  view.phase === 'installing' && 'motion-safe:animate-update-breathe'
                )}
              />
            )}
          </svg>
          {sweeping && (
            <svg viewBox="0 0 48 48" className="absolute inset-0 h-full w-full motion-safe:animate-spin motion-reduce:opacity-40">
              <circle {...RING} strokeLinecap="round" strokeDasharray={`${C * 0.28} ${C}`} className="stroke-primaryBlue motion-reduce:[stroke-dasharray:none]" />
            </svg>
          )}
          <span key={view.phase} className={cn('relative flex motion-safe:animate-update-in', failed ? 'text-decrease' : 'text-primaryBlue')}>
            <Icon
              size={20}
              className={cn(view.phase === 'restarting' && 'motion-safe:animate-spin', view.phase === 'installing' && 'motion-safe:animate-update-breathe')}
            />
          </span>
        </span>
        <div className="min-w-0 flex-1">
          <h2 id={`${ID}-title`} className="truncate text-lg font-semibold leading-tight">
            nodentity {version}
          </h2>
          <p
            id={`${ID}-status`}
            role={failed ? 'alert' : 'status'}
            className={cn('h-5 overflow-hidden text-sm leading-5', failed ? 'text-decrease' : 'text-textSecondary')}
          >
            <span key={view.phase} className="block truncate motion-safe:animate-update-status">
              {LABEL[view.phase]}
            </span>
          </p>
        </div>
        {percent !== null && (
          <span id={`${ID}-percent`} className="shrink-0 text-2xl font-semibold tabular-nums">
            {shownPercent}%
          </span>
        )}
      </div>
      {!failed && (
        <>
          <div
            id={`${ID}-meter`}
            role="progressbar"
            aria-labelledby={`${ID}-status`}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={share === null ? undefined : Math.floor(share * 100)}
            aria-valuetext={size ?? LABEL[view.phase]}
            className="relative mt-5 h-2 overflow-hidden rounded-control bg-backgroundTertiary"
          >
            {sweeping ? (
              <span
                aria-hidden
                className="absolute inset-y-0 left-0 w-1/3 rounded-[inherit] bg-primaryBlue motion-safe:animate-update-sweep motion-reduce:w-full motion-reduce:opacity-40"
              />
            ) : (
              <span
                aria-hidden
                style={{ width: `${(share ?? 0) * 100}%` }}
                className={cn(
                  'absolute inset-y-0 left-0 overflow-hidden rounded-[inherit] bg-primaryBlue transition-[width] duration-500 ease-out motion-reduce:transition-none',
                  view.phase === 'installing' && 'motion-safe:animate-update-breathe'
                )}
              >
                <span className="absolute inset-y-0 left-0 w-1/2 bg-gradient-to-r from-transparent via-white/40 to-transparent motion-safe:animate-update-sheen motion-reduce:hidden" />
              </span>
            )}
          </div>
          <p id={`${ID}-size`} className="mt-2 h-5 overflow-hidden text-sm leading-5 text-textTertiary tabular-nums">
            <span key={view.phase} className="block truncate motion-safe:animate-update-status">
              {size ?? NOTE[view.phase]}
            </span>
          </p>
        </>
      )}
      {failed && (
        <div className="mt-6 flex items-center justify-end gap-3">
          <Button id={`${ID}-close`} size="sm" onClick={close}>
            close
          </Button>
          <Button id={`${ID}-retry`} size="sm" variant="outline" onClick={onRetry}>
            retry
          </Button>
        </div>
      )}
    </dialog>
  );
}
