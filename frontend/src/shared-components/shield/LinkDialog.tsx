import { RiCloseLine } from '@remixicon/react';
import { type MouseEvent, type PointerEvent, type ReactNode, type SyntheticEvent, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { TOOL } from '@/shared-components/about/BlockTools';
import { focusOnOpen, MODAL_BODY, SHEET_DIALOG, SheetGrab, useSheetBack } from '@/shared-components/MobileSheet';
import { cn } from '@/utils/cn';

interface LinkDialogProps {
  id: string;
  title: string;
  busy?: boolean;
  onClose: () => void;
  children: ReactNode;
}

export function LinkDialog(props: LinkDialogProps) {
  const anchor = useRef<HTMLSpanElement>(null);
  const [host, setHost] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => {
    setHost(anchor.current?.ownerDocument.body ?? null);
  }, []);
  return (
    <>
      <span ref={anchor} hidden />
      {host && createPortal(<LinkBox {...props} />, host)}
    </>
  );
}

function LinkBox({ id, title, busy = false, onClose, children }: LinkDialogProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const pressedBackdrop = useRef(false);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || dialog.open) return;
    dialog.showModal();
    focusOnOpen(dialog, `#${CSS.escape(id)}-close`);
    return () => {
      if (dialog.open) dialog.close();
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
      onPointerDown={onPointerDown}
      onClick={onClick}
      onCancel={onCancel}
      onClose={(event) => {
        event.stopPropagation();
        onClose();
      }}
      className={cn(
        'm-auto w-[min(480px,calc(100vw-3rem))] md:rounded-panel border border-primaryStroke bg-backgroundSecondary p-5 text-base text-textPrimary backdrop:bg-black/60',
        SHEET_DIALOG
      )}
    >
      <SheetGrab onDismiss={close} />
      <h2 id={`${id}-title`} className="border-l-4 border-primaryBlue pl-3 pr-10 text-xl font-semibold leading-tight">
        {title}
      </h2>
      <button id={`${id}-close`} type="button" aria-label="close" disabled={busy} onClick={close} className={cn(TOOL, 'absolute right-3.5 top-3.5')}>
        <RiCloseLine size={14} aria-hidden />
      </button>
      <div data-modal-body="" className={cn('mt-5', MODAL_BODY)}>
        {children}
      </div>
    </dialog>
  );
}
