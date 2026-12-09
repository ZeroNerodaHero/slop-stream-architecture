import { RiCheckLine, RiCloseLine } from '@remixicon/react';
import { useAtomValue } from 'jotai';
import { type CSSProperties, type ReactNode, useEffect, useState } from 'react';

import { shapeAtom } from '@/infra/atoms/settings-atoms';
import {
  bucketLevel,
  FADE_MS,
  forward,
  HOLD_MS,
  ringCap,
  ringDash,
  ringRadius,
  shownProgress,
  type UploadPhase,
  type UploadRound,
  type UploadState,
  CREEP_MS,
  UPLOAD_FAILED
} from '@/infra/upload';
import { Tooltip } from '@/shared-components/Tooltip';
import { cn } from '@/utils/cn';

interface UploadProgressProps {
  kind: 'ring' | 'bucket';
  state: UploadState | null;
  round?: UploadRound;
  thin?: boolean;
  previewClassName?: string;
  onRetry?: () => void;
  className?: string;
  children?: ReactNode;
}

const ROUND: Record<UploadRound, string> = {
  avatar: 'rounded-avatar',
  emote: 'rounded-emote',
  card: 'rounded-card',
  control: 'rounded-control',
  panel: 'rounded-panel',
  square: ''
};

const FADE_IN =
  'motion-safe:transition-[opacity,transform] motion-safe:duration-200 motion-safe:ease-out motion-safe:[@starting-style]:scale-[0.6] motion-safe:[@starting-style]:opacity-0';

function useShown(state: UploadState | null): number {
  const [now, setNow] = useState(0);
  const creeping = state?.phase === 'up' && state.fullAt !== undefined;
  useEffect(() => {
    if (!creeping || state?.fullAt === undefined) return;
    const end = state.fullAt + CREEP_MS;
    const tick = setInterval(() => {
      const t = Date.now();
      setNow(t);
      if (t >= end) clearInterval(tick);
    }, 100);
    return () => clearInterval(tick);
  }, [creeping, state?.fullAt]);
  if (!state) return 0;
  const since = state.fullAt === undefined ? null : forward(0, now - state.fullAt);
  return shownProgress(state.phase === 'fail' ? 'up' : state.phase, state.sent, since);
}

function useStage(state: UploadState | null): { phase: UploadPhase | null; fading: boolean } {
  const [stage, setStage] = useState<{ id: number; fading: boolean; gone: boolean }>({ id: -1, fading: false, gone: false });
  const okId = state?.phase === 'ok' ? state.id : null;
  useEffect(() => {
    if (okId === null) return;
    const fade = setTimeout(() => setStage({ id: okId, fading: true, gone: false }), HOLD_MS);
    const gone = setTimeout(() => setStage({ id: okId, fading: true, gone: true }), HOLD_MS + FADE_MS);
    return () => {
      clearTimeout(fade);
      clearTimeout(gone);
    };
  }, [okId]);
  if (!state) return { phase: null, fading: false };
  const mine = stage.id === state.id;
  if (state.phase === 'ok' && mine && stage.gone) return { phase: 'done', fading: true };
  return { phase: state.phase, fading: state.phase === 'ok' && mine && stage.fading };
}

function Check() {
  return (
    <span
      role="img"
      aria-label="uploaded"
      className={cn('flex h-6 w-6 items-center justify-center rounded-control bg-increase text-white motion-safe:delay-300', FADE_IN)}
    >
      <RiCheckLine aria-hidden size={16} />
    </span>
  );
}

export const SAID_MS = 3000;

function Cross({ error, onClick }: { error: string; onClick?: () => void }) {
  const [said, setSaid] = useState(true);
  useEffect(() => {
    if (!said) return;
    const quiet = setTimeout(() => setSaid(false), SAID_MS);
    return () => clearTimeout(quiet);
  }, [said]);
  return (
    <Tooltip content={error} open={said}>
      <span
        role="img"
        aria-label={error}
        onClick={onClick ?? (() => setSaid(true))}
        className={cn('pointer-events-auto flex h-7 w-7 items-center justify-center rounded-control bg-decrease text-white', FADE_IN)}
      >
        <RiCloseLine aria-hidden size={18} />
      </span>
    </Tooltip>
  );
}

function Ring({ p, phase, thin, round }: { p: number; phase: UploadPhase; thin: boolean; round: UploadRound }) {
  const shape = useAtomValue(shapeAtom);
  const stroke = thin ? 2 : 3;
  const gap = thin ? 2 : 3;
  const box: CSSProperties = {
    width: `calc(100% - ${stroke}px)`,
    height: `calc(100% - ${stroke}px)`,
    rx: ringRadius(shape, round, gap + stroke / 2),
    ry: ringRadius(shape, round, gap + stroke / 2)
  } as CSSProperties;
  const color = phase === 'fail' ? 'stroke-decrease' : phase === 'ok' ? 'stroke-increase' : 'stroke-primaryBlue';
  return (
    <svg
      aria-hidden
      className="pointer-events-none absolute overflow-visible"
      style={{ top: -(stroke + gap), left: -(stroke + gap), width: `calc(100% + ${2 * (stroke + gap)}px)`, height: `calc(100% + ${2 * (stroke + gap)}px)` }}
    >
      <rect
        x={stroke / 2}
        y={stroke / 2}
        pathLength={100}
        fill="none"
        strokeWidth={stroke}
        style={box}
        className={cn(
          'motion-safe:transition-[stroke] motion-safe:duration-[160ms] motion-safe:ease-out',
          phase === 'fail' ? 'stroke-decrease/25' : 'stroke-textPrimary/[0.12]'
        )}
      />
      {p >= 0.01 && (
        <rect
          x={stroke / 2}
          y={stroke / 2}
          pathLength={100}
          fill="none"
          strokeWidth={stroke}
          strokeLinecap={ringCap(shape)}
          style={{ ...box, strokeDasharray: ringDash(p) }}
          className={cn('[transition:stroke-dasharray_150ms_cubic-bezier(0.23,1,0.32,1),stroke_160ms_cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none', color)}
        />
      )}
    </svg>
  );
}

function Bucket({ p, phase }: { p: number; phase: UploadPhase }) {
  const level = bucketLevel(p);
  const full = p >= 1 && phase !== 'fail';
  return (
    <>
      {!full && (
        <span
          aria-hidden
          className="pointer-events-none absolute inset-x-0 top-0 bg-background/[0.72] backdrop-grayscale motion-safe:transition-[height] motion-safe:duration-150 motion-safe:ease-out"
          style={{ height: level }}
        />
      )}
      {phase === 'fail' && <span aria-hidden className="pointer-events-none absolute inset-x-0 bottom-0 bg-decrease/[0.28]" style={{ top: level }} />}
      {!full && (
        <span
          aria-hidden
          className={cn(
            'pointer-events-none absolute inset-x-0 -mt-[1.5px] h-[3px] motion-safe:transition-[top,background-color] motion-safe:duration-150 motion-safe:ease-out',
            phase === 'fail' ? 'bg-decrease' : 'bg-primaryBlue'
          )}
          style={{ top: level }}
        />
      )}
    </>
  );
}

export function UploadProgress({ kind, state, round, thin = false, previewClassName, onRetry, className, children }: UploadProgressProps) {
  const p = useShown(state);
  const { phase, fading } = useStage(state);
  const shape = round ?? (kind === 'ring' ? 'avatar' : 'card');
  const busy = phase !== null && phase !== 'done';
  const error = state?.error || UPLOAD_FAILED;
  const preview = busy && state?.previewUrl ? state.previewUrl : null;
  const retry = phase === 'fail' && onRetry;
  const shown = preview && (
    <img src={preview} alt="" draggable={false} className={cn('pointer-events-none absolute inset-0 h-full w-full object-cover', previewClassName)} />
  );

  return (
    <div
      data-upload={kind}
      data-upload-phase={phase ?? 'done'}
      aria-busy={phase === 'up' || undefined}
      className={cn('relative', kind === 'bucket' && busy && cn('overflow-hidden', ROUND[shape]), className)}
    >
      {kind === 'ring' ? (
        <div className={cn('relative flex', busy && cn('overflow-hidden', ROUND[shape]))}>
          {children}
          {shown}
          {busy && <Layers kind={kind} phase={phase} p={p} fading={fading} />}
        </div>
      ) : (
        <>
          {children}
          {shown}
          {busy && <Layers kind={kind} phase={phase} p={p} fading={fading} />}
        </>
      )}
      {busy && kind === 'ring' && (
        <span
          aria-hidden
          className={cn('pointer-events-none absolute inset-0 motion-safe:transition-opacity motion-safe:duration-[400ms] motion-safe:ease-out', fading && 'opacity-0')}
        >
          <Ring p={p} phase={phase} thin={thin} round={shape} />
        </span>
      )}
      {retry && (
        <button
          type="button"
          aria-label="retry upload"
          onClick={onRetry}
          className={cn(
            'absolute inset-0 cursor-pointer focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primaryBlue',
            ROUND[shape]
          )}
        />
      )}
      {busy && (
        <span
          className={cn(
            'pointer-events-none absolute inset-0 flex items-center justify-center motion-safe:transition-opacity motion-safe:duration-[400ms] motion-safe:ease-out',
            fading && 'opacity-0'
          )}
        >
          {phase === 'ok' && <Check />}
          {phase === 'fail' && <Cross error={error} onClick={retry || undefined} />}
        </span>
      )}
    </div>
  );
}

function Layers({ kind, phase, p, fading }: { kind: 'ring' | 'bucket'; phase: UploadPhase; p: number; fading: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        'pointer-events-none absolute inset-0 overflow-hidden motion-safe:transition-opacity motion-safe:duration-[400ms] motion-safe:ease-out',
        fading && 'opacity-0'
      )}
    >
      {kind === 'ring' && phase === 'up' && <span className="absolute inset-0 bg-black/15" />}
      {kind === 'ring' && phase === 'fail' && (
        <span className="absolute inset-0 bg-black/35 motion-safe:transition-opacity motion-safe:duration-[160ms] motion-safe:ease-out motion-safe:[@starting-style]:opacity-0" />
      )}
      {kind === 'bucket' && <Bucket p={p} phase={phase} />}
      {phase === 'ok' && (
        <span className="absolute inset-0 bg-increase/35 motion-safe:transition-transform motion-safe:duration-300 motion-safe:ease-move motion-safe:[@starting-style]:translate-y-full" />
      )}
    </span>
  );
}
