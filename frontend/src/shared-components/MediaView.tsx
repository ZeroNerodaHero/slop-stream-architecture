import { RiArrowLeftSLine, RiArrowRightSLine, RiCloseLine } from '@remixicon/react';
import { useLayoutEffect, useRef, useState } from 'react';

import { type ChatVideo, posterSrc, videoSrc } from '@/infra/chat-video';
import { Button } from '@/shared-components/Button';
import { SHEET_CLOSE, useSheetBack } from '@/shared-components/MobileSheet';
import { CHIP, CHIP_BUTTON, ControlTip } from '@/shared-components/VideoControls';
import { cn } from '@/utils/cn';

export type MediaItem = { kind: 'picture'; id: string } | { kind: 'video'; video: ChatVideo; poster?: string };

interface MediaViewProps {
  items: MediaItem[];
  srcOf?: (id: string) => string;
  blurred?: (id: string) => boolean;
  onShow?: (id: string) => void;
  at: number;
  onStep?: (by: number) => void;
  onClose: () => void;
}

const MEDIA_EDGE = 3;

const keyOf = (item: MediaItem) => (item.kind === 'picture' ? `p:${item.id}` : `v:${item.video.id}`);

export function MediaView({ items, srcOf = posterSrc, blurred = () => false, onShow, at, onStep, onClose }: MediaViewProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const pressedBeside = useRef(false);
  const [ratios, setRatios] = useState<Record<string, number>>({});
  const many = items.length > 1 && !!onStep;
  const shown = items[at];
  const key = shown === undefined ? undefined : keyOf(shown);
  const ratio = key === undefined ? undefined : ratios[key];
  const word = shown?.kind === 'video' ? 'video' : 'picture';

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || dialog.open) return;
    dialog.showModal();
    return () => {
      if (dialog.open) dialog.close();
    };
  }, []);

  const close = () => dialogRef.current?.close();
  useSheetBack(close);
  const beside = (target: EventTarget) => target instanceof Element && !target.closest('button, img, video, [data-sensitive]');
  const span = 100 - 2 * MEDIA_EDGE;
  const measured = (w: number, h: number) => {
    if (key !== undefined && w && h) setRatios((all) => ({ ...all, [key]: w / h }));
  };
  const fit = ratio === undefined ? undefined : { width: `min(${span}cqw, calc(${span}cqh * ${ratio}))` };

  return (
    <dialog
      ref={dialogRef}
      id="chat-picture-view"
      aria-label={many ? `${word} ${at + 1} of ${items.length}` : word}
      onClose={onClose}
      onPointerDown={(e) => {
        pressedBeside.current = beside(e.target);
      }}
      onClick={(e) => {
        if (pressedBeside.current && beside(e.target)) close();
      }}
      onKeyDown={(e) => {
        if (!many || !onStep || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return;
        if (e.target instanceof HTMLVideoElement) return;
        e.preventDefault();
        onStep(e.key === 'ArrowLeft' ? -1 : 1);
      }}
      className="fixed inset-0 m-0 hidden h-auto w-auto max-h-none max-w-none flex-col overflow-hidden border-0 bg-neutral-700/85 p-0 backdrop:bg-transparent open:flex [container-type:size]"
    >
      <div className="flex-1" />
      {shown?.kind === 'picture' && blurred(shown.id) && (
        <span
          data-sensitive={shown.id}
          className="flex shrink-0 flex-col items-center gap-2 self-center rounded-card bg-backgroundTertiary px-8 py-10 text-sm text-textPrimary"
        >
          sensitive
          <Button size="sm" aria-label="show sensitive picture" onClick={() => onShow?.(shown.id)}>
            show
          </Button>
        </span>
      )}
      {shown?.kind === 'picture' && !blurred(shown.id) && (
        <img
          key={key}
          src={srcOf(shown.id)}
          alt=""
          draggable={false}
          onLoad={(e) => measured(e.currentTarget.naturalWidth, e.currentTarget.naturalHeight)}
          style={fit}
          className={cn('shrink-0 self-center', ratio === undefined && 'invisible')}
        />
      )}
      {shown?.kind === 'video' && (
        <video
          key={key}
          id="chat-video-view"
          src={videoSrc(shown.video.id)}
          poster={shown.poster ?? posterSrc(shown.video.poster)}
          controls
          autoPlay
          playsInline
          aria-label="video"
          onLoadedMetadata={(e) => measured(e.currentTarget.videoWidth, e.currentTarget.videoHeight)}
          style={fit}
          className={cn('shrink-0 self-center bg-black', ratio === undefined && 'invisible')}
        />
      )}
      <div className="flex-1 bg-primaryBlue/10" />
      <button
        type="button"
        id="chat-picture-close"
        aria-label="close"
        className={cn(CHIP_BUTTON, 'group/control absolute right-3 top-3 h-10 w-10 justify-center', SHEET_CLOSE)}
        onClick={close}
      >
        <RiCloseLine aria-hidden size={24} />
        <ControlTip at="below-right">close</ControlTip>
      </button>
      {many && onStep && (
        <>
          <span
            id="chat-picture-count"
            aria-hidden
            className={cn(CHIP, 'pointer-events-none absolute right-16 top-3 h-10 items-center px-3 text-sm font-semibold tabular-nums')}
          >
            {at + 1} / {items.length}
          </span>
          <button
            type="button"
            id="chat-picture-prev"
            aria-label="previous picture"
            className={cn(CHIP_BUTTON, 'group/control absolute left-3 top-1/2 h-12 w-12 -translate-y-1/2 justify-center')}
            onClick={() => onStep(-1)}
          >
            <RiArrowLeftSLine aria-hidden size={32} />
            <ControlTip at="above-left">previous picture</ControlTip>
          </button>
          <button
            type="button"
            id="chat-picture-next"
            aria-label="next picture"
            className={cn(CHIP_BUTTON, 'group/control absolute right-3 top-1/2 h-12 w-12 -translate-y-1/2 justify-center')}
            onClick={() => onStep(1)}
          >
            <RiArrowRightSLine aria-hidden size={32} />
            <ControlTip at="above-right">next picture</ControlTip>
          </button>
        </>
      )}
    </dialog>
  );
}
