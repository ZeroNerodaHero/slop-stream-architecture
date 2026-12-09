import { RiCloseLine, RiUpload2Line } from '@remixicon/react';
import { type MouseEvent, type PointerEvent, type ReactNode, type SyntheticEvent, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { type AvatarChoice, avatarSaveOf, firstChoice } from '@/infra/avatar-pick';
import { cropAvatar, pickMyAvatar, saveMyAvatar } from '@/infra/atoms/profile-atoms';
import { FADE_MS, HOLD_MS, useUpload } from '@/infra/upload';
import { Avatar } from '@/shared-components/Avatar';
import { Button } from '@/shared-components/Button';
import { GeneratedAvatar } from '@/shared-components/GeneratedAvatar';
import { SHEET_DIALOG, SheetGrab, useSheetBack } from '@/shared-components/MobileSheet';
import { Tooltip } from '@/shared-components/Tooltip';
import { UploadProgress } from '@/shared-components/UploadProgress';
import { cn } from '@/utils/cn';

interface AvatarDialogProps {
  name: string;
  version: number | null;
  custom: number | null;
  onClose: () => void;
}

interface Fresh {
  blob: Blob;
  url: string;
}

const BIG = 'h-48 w-48 md:h-[216px] md:w-[216px]';
const SMALL = 'h-10 w-10';

export function AvatarDialog(props: AvatarDialogProps) {
  const anchor = useRef<HTMLSpanElement>(null);
  const [host, setHost] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => {
    setHost(anchor.current?.ownerDocument.body ?? null);
  }, []);
  return (
    <>
      <span ref={anchor} hidden />
      {host && createPortal(<AvatarBox {...props} />, host)}
    </>
  );
}

function AvatarBox({ name, version, custom, onClose }: AvatarDialogProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const pressedBackdrop = useRef(false);
  const [choice, setChoice] = useState<AvatarChoice>(() => firstChoice(version));
  const [fresh, setFresh] = useState<Fresh | null>(null);
  const [busy, setBusy] = useState(false);
  const up = useUpload();
  const plan = avatarSaveOf(version, custom, choice, fresh?.blob ?? null);
  const hasYours = fresh !== null || custom !== null;

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || dialog.open) return;
    dialog.showModal();
    dialog.focus();
    return () => {
      if (dialog.open) dialog.close();
    };
  }, []);

  useEffect(() => {
    if (!fresh) return;
    return () => URL.revokeObjectURL(fresh.url);
  }, [fresh]);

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

  async function pick(file: File) {
    const blob = await cropAvatar(file);
    if (!blob) return;
    up.clear();
    setFresh({ blob, url: URL.createObjectURL(blob) });
    setChoice('yours');
  }

  async function sendAvatar(picture: Blob): Promise<boolean> {
    const sent = await up.run(null, (onProgress) => saveMyAvatar(picture, onProgress).then(() => true));
    if (!sent) return false;
    await new Promise((done) => setTimeout(done, HOLD_MS + FADE_MS));
    return true;
  }

  async function save() {
    if (plan.kind === 'none' || busy) return;
    setBusy(true);
    const ok = plan.kind === 'upload' ? await sendAvatar(plan.picture) : await pickMyAvatar(plan.pick);
    setBusy(false);
    if (ok) dialogRef.current?.close();
  }

  const yours = (size: string) =>
    fresh ? (
      <img src={fresh.url} alt="" draggable={false} className={cn('shrink-0 rounded-avatar border border-primaryStroke object-cover', size)} />
    ) : (
      <Avatar name={name} version={custom} className={cn('mr-0 shrink-0', size)} />
    );
  const generated = (size: string) => <GeneratedAvatar name={name} className={size} />;

  return (
    <dialog
      ref={dialogRef}
      id="avatar-dialog"
      data-sheet=""
      aria-labelledby="avatar-dialog-title"
      aria-busy={busy}
      tabIndex={-1}
      onPointerDown={onPointerDown}
      onClick={onClick}
      onCancel={onCancel}
      onClose={(event) => {
        if (event.target !== event.currentTarget) return;
        event.stopPropagation();
        onClose();
      }}
      className={cn(
        'm-auto w-[min(380px,calc(100vw-3rem))] outline-none md:rounded-panel border border-primaryStroke bg-backgroundSecondary p-5 text-base text-textPrimary backdrop:bg-black/60',
        SHEET_DIALOG
      )}
    >
      <SheetGrab onDismiss={close} />
      <div className="mb-4 flex items-center justify-between gap-3">
        <h2 id="avatar-dialog-title" className="border-l-4 border-primaryBlue pl-2.5 text-lg font-semibold leading-tight">
          picture
        </h2>
        <Tooltip content="close" at="left">
          <button
            id="avatar-dialog-close"
            type="button"
            aria-label="close"
            aria-keyshortcuts="Escape"
            disabled={busy}
            onClick={close}
            className="flex h-8 w-8 items-center justify-center rounded-control border border-primaryStroke bg-backgroundSecondary text-textSecondary transition-[color,border-color,transform] duration-100 hover:border-primaryBlue hover:text-primaryBlue focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-primaryBlue active:scale-[0.97] motion-reduce:active:scale-100 max-md:hidden"
          >
            <RiCloseLine aria-hidden size={18} />
          </button>
        </Tooltip>
      </div>
      <div id="avatar-dialog-preview" data-choice={choice} className="flex justify-center">
        <UploadProgress kind="ring" state={choice === 'yours' ? up.state : null} onRetry={() => fileRef.current?.click()} className="flex">
          {choice === 'yours' && hasYours ? yours(BIG) : generated(BIG)}
        </UploadProgress>
      </div>
      <div role="radiogroup" aria-labelledby="avatar-dialog-title" className="mt-3.5 flex gap-2">
        {hasYours ? (
          <Tile id="avatar-dialog-yours" on={choice === 'yours'} disabled={busy} onPick={() => setChoice('yours')} face={yours(SMALL)}>
            yours
          </Tile>
        ) : (
          <button
            id="avatar-dialog-yours"
            type="button"
            disabled={busy}
            onClick={() => fileRef.current?.click()}
            className="flex min-w-0 flex-1 cursor-pointer select-none items-center gap-2.5 rounded-card border border-dashed border-primaryStroke bg-background p-2 text-left text-sm font-semibold text-textTertiary transition-[color,background-color,border-color,transform] duration-100 hover:border-secondaryStroke hover:bg-backgroundTertiary focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primaryBlue active:scale-[0.97] disabled:cursor-default motion-reduce:active:scale-100"
          >
            <span aria-hidden className={cn('flex shrink-0 items-center justify-center rounded-avatar border-[1.5px] border-dashed border-secondaryStroke', SMALL)}>
              <RiUpload2Line size={18} />
            </span>
            yours
          </button>
        )}
        <Tile id="avatar-dialog-generated" on={choice === 'generated'} disabled={busy} onPick={() => setChoice('generated')} face={generated(SMALL)}>
          generated
        </Tile>
      </div>
      <div className="mt-[18px] flex items-center gap-2">
        <Button id="avatar-dialog-upload" size="sm" variant="outline" className="gap-1.5" disabled={busy} onClick={() => fileRef.current?.click()}>
          <RiUpload2Line aria-hidden size={16} />
          upload
        </Button>
        <input
          ref={fileRef}
          id="avatar-dialog-file"
          type="file"
          accept="image/*"
          aria-label="upload"
          tabIndex={-1}
          className="sr-only"
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = '';
            if (file) void pick(file);
          }}
        />
        <span className="flex-1" />
        <Button id="avatar-dialog-cancel" size="sm" disabled={busy} onClick={close}>
          cancel
        </Button>
        <Button id="avatar-dialog-save" size="sm" variant="primary" disabled={plan.kind === 'none' || busy} aria-busy={busy} onClick={() => void save()}>
          save
        </Button>
      </div>
    </dialog>
  );
}

function Tile({ id, on, disabled, onPick, face, children }: { id: string; on: boolean; disabled: boolean; onPick: () => void; face: ReactNode; children: ReactNode }) {
  return (
    <label
      htmlFor={id}
      className={cn(
        'flex min-w-0 flex-1 cursor-pointer select-none items-center gap-2.5 rounded-card border p-2 text-sm font-semibold text-textPrimary transition-[color,background-color,border-color,transform] duration-100 active:scale-[0.97] motion-reduce:active:scale-100',
        'has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-primaryBlue has-[:disabled]:cursor-default',
        on ? 'border-2 border-primaryBlue bg-primaryBlue/[0.08] p-[7px]' : 'border-primaryStroke bg-background hover:border-secondaryStroke hover:bg-backgroundTertiary'
      )}
    >
      <input id={id} type="radio" name="avatar-dialog-choice" checked={on} disabled={disabled} onChange={onPick} className="sr-only" />
      {face}
      <span className="min-w-0 truncate">{children}</span>
      <span aria-hidden className={cn('ml-auto h-4 w-4 shrink-0 rounded-[50%]', on ? 'border-[5px] border-primaryBlue' : 'border-[1.5px] border-secondaryStroke')} />
    </label>
  );
}
