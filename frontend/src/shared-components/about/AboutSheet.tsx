import { type MouseEvent, type PointerEvent, type ReactNode, useLayoutEffect, useRef } from 'react';

import { focusOnOpen, SHEET_DIALOG, SHEET_TALL, SheetGrab, useSheetBack } from '@/shared-components/MobileSheet';
import { cn } from '@/utils/cn';

export function AboutSheet({ id, label, onClose, children }: { id: string; label: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement | null>(null);
  const pressedBackdrop = useRef(false);
  const latest = useRef(onClose);
  useLayoutEffect(() => {
    latest.current = onClose;
  });
  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!dialog || dialog.open) return;
    dialog.showModal();
    focusOnOpen(dialog, 'button, input, textarea');
    return () => {
      if (dialog.open) dialog.close();
    };
  }, []);
  const close = () => ref.current?.close();
  useSheetBack(close);
  return (
    <dialog
      ref={ref}
      id={id}
      data-sheet=""
      aria-label={label}
      onPointerDown={(e: PointerEvent<HTMLDialogElement>) => {
        pressedBackdrop.current = e.target === e.currentTarget;
      }}
      onClick={(e: MouseEvent<HTMLDialogElement>) => {
        if (pressedBackdrop.current && e.target === e.currentTarget) close();
      }}
      onClose={(e) => {
        e.stopPropagation();
        latest.current();
      }}
      className={cn(
        'm-auto w-[min(420px,calc(100vw-3rem))] open:flex open:flex-col border border-primaryStroke bg-backgroundSecondary px-4 text-textPrimary backdrop:bg-black/60 md:rounded-panel',
        SHEET_DIALOG,
        SHEET_TALL
      )}
    >
      <SheetGrab onDismiss={close} />
      {children}
    </dialog>
  );
}
