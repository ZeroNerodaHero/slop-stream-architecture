import { RiCloseLine, RiLoader4Line } from '@remixicon/react';
import { type MouseEvent, type PointerEvent, type ReactNode, type SyntheticEvent, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { TOOL } from '@/shared-components/about/BlockTools';
import { Button } from '@/shared-components/Button';
import { TextNotice } from '@/shared-components/NoticeDialog';
import { MODAL_BODY, SHEET_DIALOG, SheetGrab, useSheetBack } from '@/shared-components/MobileSheet';
import { cn } from '@/utils/cn';

const FOOT = 'mt-6 flex items-center justify-end';

interface ConfirmDialogProps {
  id: string;
  title: string;
  icon?: ReactNode;
  closable?: boolean;
  message?: string;
  children?: ReactNode;
  footerStart?: ReactNode;
  yes: string;
  no?: string | null;
  yesVariant?: 'danger' | 'primary' | 'secondary';
  onNoClick?: () => void;
  stayOpen?: boolean;
  alone?: boolean;
  busy?: boolean;
  error?: string;
  onYes: () => void;
  onNo: () => void;
}

export function ConfirmDialog(props: ConfirmDialogProps) {
  const anchor = useRef<HTMLSpanElement>(null);
  const [host, setHost] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => {
    setHost(anchor.current?.ownerDocument.body ?? null);
  }, []);
  return (
    <>
      <span ref={anchor} hidden />
      {host && createPortal(<ConfirmBox {...props} />, host)}
    </>
  );
}

function ConfirmBox({
  id,
  title,
  icon,
  closable = false,
  message,
  children,
  footerStart,
  yes,
  no = 'no',
  yesVariant = 'danger',
  onNoClick,
  stayOpen = false,
  alone = false,
  busy = false,
  error,
  onYes,
  onNo
}: ConfirmDialogProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const saidYes = useRef(false);
  const pressedBackdrop = useRef(false);
  const [closedError, setClosedError] = useState('');
  if (!error && closedError) setClosedError('');

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || dialog.open) return;
    dialog.showModal();
    (dialog.querySelector<HTMLElement>(`#${CSS.escape(id)}-${alone ? 'ok' : 'no'}`) ?? dialog.querySelector<HTMLElement>(`#${CSS.escape(id)}-yes`))?.focus();
    return () => {
      if (!dialog.open) return;
      dialog.close();
      onNo();
    };
  }, []);

  const close = () => {
    if (!busy) dialogRef.current?.close();
  };
  const onCancel = (e: SyntheticEvent<HTMLDialogElement>) => {
    if (busy) e.preventDefault();
  };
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
      id={id}
      data-sheet=""
      aria-labelledby={`${id}-title`}
      aria-describedby={message ? `${id}-message` : undefined}
      onPointerDown={onPointerDown}
      onClick={onClick}
      onCancel={onCancel}
      onClose={(event) => {
        event.stopPropagation();
        if (saidYes.current) onYes();
        else onNo();
      }}
      className={cn(
        'm-auto w-[min(420px,calc(100vw-3rem))] md:rounded-panel border border-primaryStroke bg-backgroundSecondary p-6 text-base text-textPrimary backdrop:bg-black/60',
        closable && 'p-5',
        SHEET_DIALOG
      )}
    >
      <SheetGrab onDismiss={close} />
      <h2
        id={`${id}-title`}
        className={cn('border-l-4 border-primaryBlue pl-3 text-xl font-semibold leading-tight', icon && 'flex items-center gap-2', closable && 'pr-10')}
      >
        {icon}
        {title}
      </h2>
      {closable && (
        <button id={`${id}-close`} type="button" aria-label="close" disabled={busy} onClick={close} className={cn(TOOL, 'absolute right-3.5 top-3.5')}>
          <RiCloseLine size={14} aria-hidden />
        </button>
      )}
      {(message || children) && (
        <div data-modal-body="" className={cn('mt-5', MODAL_BODY)}>
          {message && (
            <p id={`${id}-message`} className={cn('text-textSecondary', closable && 'text-sm')}>
              {message}
            </p>
          )}
          {children}
        </div>
      )}
      <p id={`${id}-error`} role="alert" className="sr-only">
        {error}
      </p>
      {error && error !== closedError && <TextNotice id={`${id}-error-dialog`} text={error} onClose={() => setClosedError(error)} />}
      {alone ? (
        <div className={cn(FOOT, (message || children) && 'mt-5')}>
          <Button id={`${id}-ok`} size="sm" variant="primary" onClick={close}>
            {yes}
          </Button>
        </div>
      ) : stayOpen ? (
        <div className={cn(FOOT, 'gap-3', footerStart && 'flex-wrap justify-between', (message || children) && 'mt-5')}>
          {footerStart}
          <span className="ml-auto flex items-center gap-3">
            {no !== null && (
              <Button id={`${id}-no`} size="sm" disabled={busy} onClick={onNoClick ?? close}>
                {no}
              </Button>
            )}
            {closable ? (
              <Button id={`${id}-yes`} size="sm" variant={yesVariant} className="relative" disabled={busy} aria-busy={busy} onClick={onYes}>
                <span className={cn(busy && 'invisible')}>{yes}</span>
                {busy && (
                  <span className="absolute inset-0 flex items-center justify-center">
                    <RiLoader4Line aria-hidden size={14} className="motion-safe:animate-spin" />
                  </span>
                )}
              </Button>
            ) : (
              <Button id={`${id}-yes`} size="sm" variant={yesVariant} className="gap-1.5" disabled={busy} aria-busy={busy} onClick={onYes}>
                {busy && <RiLoader4Line aria-hidden size={14} className="motion-safe:animate-spin" />}
                {yes}
              </Button>
            )}
          </span>
        </div>
      ) : (
        <div className={cn(FOOT, 'gap-3', (message || children) && 'mt-5')}>
          <button id={`${id}-no`} type="button" className="text-base font-semibold text-textTertiary" onClick={close}>
            {no}
          </button>
          <Button
            id={`${id}-yes`}
            variant="danger"
            className="px-4 py-2"
            onClick={() => {
              saidYes.current = true;
              close();
            }}
          >
            {yes}
          </Button>
        </div>
      )}
    </dialog>
  );
}
