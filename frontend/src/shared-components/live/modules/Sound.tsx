import { RiFilter3Line, RiMicLine, RiVoiceprintLine, RiVolumeMuteLine, RiVolumeUpLine } from '@remixicon/react';
import { useAtomValue } from 'jotai';
import { type ReactNode, useCallback, useEffect, useRef } from 'react';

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
import { LevelMeter } from '@/shared-components/LevelMeter';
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

const CLIP_TIP = 'too loud: it clips, and the limiter is holding it down';

function Meter({ id, label, muted, clip }: { id: string; label: string; muted: boolean; clip?: boolean }) {
  const off = useRef(muted);
  useEffect(() => {
    off.current = muted;
  }, [muted]);
  const read = useCallback((now: number) => (off.current ? 0 : readMixLevel(id, now)), [id]);
  const clipping = useCallback((now: number) => !off.current && mixClipping(now), []);
  return <LevelMeter id={`level-${id}`} label={label} read={read} clipping={clip ? clipping : undefined} clipId={clip ? 'clip' : undefined} clipTip={CLIP_TIP} />;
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
