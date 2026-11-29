import { RiFilter3Line, RiMicLine, RiVoiceprintLine, RiVolumeMuteLine, RiVolumeUpLine } from '@remixicon/react';
import { useAtomValue } from 'jotai';
import { type ReactNode, useEffect, useRef, useState } from 'react';

import {
  faderMasterAtom,
  faderRowsAtom,
  hasMicAtom,
  MASTER,
  mixClipping,
  mixerRunningAtom,
  type MixRow,
  micDeviceAtom,
  micDevicesAtom,
  micProcessingAtom,
  nativeMicOnAtom,
  readMixLevel,
  refreshMicDevices,
  resumeMixer,
  setMicDevice,
  setMicProcessing,
  setMixLevel,
  setMixMuted,
  webAudio
} from '@/infra/atoms/publish-atoms';
import type { Place } from '@/infra/live-dock';
import { inTauri } from '@/infra/update-check';
import { Button } from '@/shared-components/Button';
import { Slider } from '@/shared-components/Slider';
import { ICON_BUTTON } from '@/shared-components/live/Collapsible';
import { DevicePick } from '@/shared-components/live/DevicePick';
import { DockPanel } from '@/shared-components/live/Dock';
import { Tooltip } from '@/shared-components/Tooltip';
import { cn } from '@/utils/cn';
import { HERE } from '@/infra/here';

const DESKTOP = inTauri();

function decibels(level: number): string {
  if (level <= 0) return 'silent';
  const db = 60 * Math.log10(level);
  return db > -0.05 ? '0 dB' : `${db.toFixed(0)} dB`;
}

const SEGMENTS = 16;
const AMBER_FROM = 11;
const CLIP_TIP = 'too loud: it clips, and the limiter is holding it down';

function segmentTone(i: number): string {
  if (i === SEGMENTS - 1) return 'data-[lit]:bg-decrease';
  if (i >= AMBER_FROM) return 'data-[lit]:bg-caution';
  return 'data-[lit]:bg-increase';
}

function Meter({ id, label, muted, clip }: { id: string; label: string; muted: boolean; clip?: boolean }) {
  const root = useRef<HTMLSpanElement | null>(null);
  const off = useRef(muted);
  const [clipping, setClipping] = useState(false);
  useEffect(() => {
    off.current = muted;
  }, [muted]);
  useEffect(() => {
    const el = root.current;
    if (!el) return;
    const segments = Array.from(el.children) as HTMLElement[];
    const win = el.ownerDocument.defaultView ?? window;
    let frame = 0;
    let shown = -1;
    let lit = -1;
    let hot = false;
    if (clip) el.dataset.clipping = 'false';
    const paint = (now: number) => {
      const level = off.current ? 0 : readMixLevel(id, now);
      const pct = Math.round(level * 100);
      if (pct !== shown) {
        shown = pct;
        el.setAttribute('aria-valuenow', String(pct));
      }
      const count = Math.round(level * SEGMENTS);
      const clipped = clip === true && !off.current && mixClipping(now);
      if (count !== lit || clipped !== hot) {
        lit = count;
        segments.forEach((seg, i) => {
          const on = i < count || (clipped && i === SEGMENTS - 1);
          if (on) seg.dataset.lit = '';
          else delete seg.dataset.lit;
        });
      }
      if (clipped !== hot) {
        hot = clipped;
        el.dataset.clipping = clipped ? 'true' : 'false';
        setClipping(clipped);
      }
      frame = win.requestAnimationFrame(paint);
    };
    frame = win.requestAnimationFrame(paint);
    return () => win.cancelAnimationFrame(frame);
  }, [id, clip]);
  const meter = (
    <span
      ref={root}
      id={`level-${id}`}
      role="meter"
      aria-label={`${label} level`}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={0}
      className="flex h-2 min-w-0 flex-1 items-stretch gap-0.5"
    >
      {Array.from({ length: SEGMENTS }, (_, i) => (
        <span key={i} id={clip && i === SEGMENTS - 1 ? 'clip' : undefined} className={cn('block min-w-0 flex-1 bg-backgroundTertiary', segmentTone(i))} />
      ))}
    </span>
  );
  if (!clip) return meter;
  return <Tooltip content={clipping ? CLIP_TIP : null}>{meter}</Tooltip>;
}

const LINE_WORD = 'text-[10px] leading-none text-textTertiary';

function Row({ row, master = false, extra }: { row: MixRow; master?: boolean; extra?: ReactNode }) {
  const value = row.muted ? 'muted' : decibels(row.level);
  return (
    <li id={`mix-${row.id}`} className={cn('flex items-center gap-2.5 px-3 py-1', master && 'border-t-2 border-primaryStroke')}>
      <Tooltip content={row.muted ? 'muted. click to unmute' : 'mute'}>
        <button
          id={`mute-${row.id}`}
          type="button"
          aria-pressed={row.muted}
          aria-label={row.muted ? `unmute ${row.label}` : `mute ${row.label}`}
          onClick={() => setMixMuted(row.id, !row.muted)}
          className={cn(ICON_BUTTON, row.muted && 'border-decrease text-decrease hover:border-decrease hover:text-decrease')}
        >
          {row.muted ? <RiVolumeMuteLine aria-hidden size={16} /> : <RiVolumeUpLine aria-hidden size={16} />}
        </button>
      </Tooltip>
      <span className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="flex min-w-0 items-baseline gap-2">
          <span className={cn('min-w-0 flex-1 truncate text-sm leading-4', master ? 'text-textPrimary' : 'text-textSecondary')}>{row.label}</span>
          <span id={`gain-${row.id}-value`} className={cn('shrink-0 text-xs leading-4 tabular-nums', row.muted ? 'text-decrease' : 'text-textTertiary')}>
            {value}
          </span>
        </span>
        <span className="grid grid-cols-[2.25rem_minmax(0,1fr)] items-center gap-x-2 gap-y-1">
          <span className={LINE_WORD}>volume</span>
          <Slider
            id={`gain-${row.id}`}
            tone="thin"
            ariaLabel={`${row.label} volume`}
            value={row.level}
            format={decibels}
            onChange={(level) => setMixLevel(row.id, level)}
          />
          <span className={LINE_WORD}>level</span>
          <Meter id={row.id} label={row.label} muted={row.muted} clip={master} />
        </span>
      </span>
      {extra && <span className="flex shrink-0 items-center gap-1">{extra}</span>}
    </li>
  );
}

function MicTools() {
  const native = useAtomValue(nativeMicOnAtom);
  const { suppress, gate } = useAtomValue(micProcessingAtom);
  if (!native) return null;
  return (
    <>
      <Tooltip content={suppress ? 'noise suppression on' : 'noise suppression off'}>
        <button
          id="mic-suppress"
          type="button"
          aria-pressed={suppress}
          aria-label="noise suppression"
          onClick={() => void setMicProcessing({ suppress: !suppress })}
          className={cn(ICON_BUTTON, suppress && 'border-primaryBlue text-primaryBlue')}
        >
          <RiVoiceprintLine aria-hidden size={16} />
        </button>
      </Tooltip>
      <Tooltip content={gate ? 'noise gate on' : 'noise gate off'}>
        <button
          id="mic-gate"
          type="button"
          aria-pressed={gate}
          aria-label="noise gate"
          onClick={() => void setMicProcessing({ gate: !gate })}
          className={cn(ICON_BUTTON, gate && 'border-primaryBlue text-primaryBlue')}
        >
          <RiFilter3Line aria-hidden size={16} />
        </button>
      </Tooltip>
    </>
  );
}

const extraOf = (id: string): ReactNode => (id === 'mic' ? <MicTools /> : undefined);

export function MixerBody() {
  const rows = useAtomValue(faderRowsAtom);
  const master = useAtomValue(faderMasterAtom);
  const running = useAtomValue(mixerRunningAtom);
  if (!webAudio) return <p className="px-3 py-3 text-sm text-textTertiary">{HERE} has no web audio: the mic goes out as it is</p>;
  return (
    <>
      {!running && (
        <div className="flex flex-wrap items-center gap-3 border-b border-primaryStroke px-3 py-2 text-sm text-decrease">
          the browser paused the sound: the stream is silent
          <Button id="mixer-resume" variant="primary" size="sm" onClick={() => void resumeMixer()}>
            sound on
          </Button>
        </div>
      )}
      <ul className="m-0 list-none divide-y divide-primaryStroke p-0">
        {rows.length === 0 && <li className="px-3 py-2 text-sm text-textTertiary">no mic: the stream is silent</li>}
        {rows.map((row) => (
          <Row key={row.id} row={row} extra={DESKTOP ? extraOf(row.id) : undefined} />
        ))}
        <Row row={{ ...master, id: MASTER }} master />
      </ul>
    </>
  );
}

const refreshMics = () => void refreshMicDevices();

function MicPick() {
  const hasMic = useAtomValue(hasMicAtom);
  const devices = useAtomValue(micDevicesAtom);
  const current = useAtomValue(micDeviceAtom);
  if (!hasMic) return <p className="px-3 py-2 text-sm text-textTertiary">no mic: the stream is silent</p>;
  return (
    <div className="px-3 py-2">
      <DevicePick
        id="mic-device"
        label="the mic that goes out"
        icon={RiMicLine}
        value={current}
        devices={devices}
        fallback="default mic"
        on={hasMic}
        refresh={refreshMics}
        onPick={(id) => void setMicDevice(id)}
      />
    </div>
  );
}

function SoundBody() {
  return (
    <div className="flex flex-col">
      <MixerBody />
      <MicPick />
    </div>
  );
}

export function SoundModule({ place }: { place: Place }) {
  return (
    <DockPanel tab="sound" place={place}>
      <SoundBody />
    </DockPanel>
  );
}
