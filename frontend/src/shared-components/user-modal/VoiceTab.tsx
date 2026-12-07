import { RiCameraLine, RiCameraOffLine, RiStopFill } from '@remixicon/react';
import { useAtomValue } from 'jotai';
import { type KeyboardEvent as KeyEvent, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react';

import {
  DEFAULT_DEVICE,
  gateFraction,
  holdVoiceMic,
  keyName,
  openVoiceCamera,
  playTestTone,
  PTT_DELAY_MAX,
  readVoiceMicLevel,
  refreshVoiceDevices,
  releaseVoiceMic,
  setVoiceAutoGain,
  setVoiceCamera,
  setVoiceEchoCancellation,
  setVoiceGate,
  setVoiceInput,
  setVoiceIsolation,
  setVoiceMode,
  setVoiceOutput,
  setVoicePttDelay,
  setVoicePttKey,
  SINK_SUPPORTED,
  type VoiceDevice,
  type VoiceMode,
  voiceAutoGainAtom,
  voiceCameraAtom,
  voiceDevicesAtom,
  voiceEchoCancellationAtom,
  voiceGateAtom,
  voiceInputAtom,
  voiceIsolationAtom,
  voiceIsolationFailedAtom,
  voiceModeAtom,
  voiceOutputAtom,
  voicePttDelayAtom,
  voicePttKeyAtom
} from '@/infra/atoms/voice-atoms';
import { FLOOR_DB } from '@/infra/mic-level';
import { Button } from '@/shared-components/Button';
import { LevelMeter } from '@/shared-components/LevelMeter';
import { Select } from '@/shared-components/Select';
import { Slider } from '@/shared-components/Slider';
import { Tooltip } from '@/shared-components/Tooltip';
import { Block, CHECKBOX, Info, Status } from '@/shared-components/user-modal/parts';
import { cn } from '@/utils/cn';
import { HERE } from '@/infra/here';

const optionsOf = (list: readonly VoiceDevice[]) => [{ value: DEFAULT_DEVICE, label: 'default' }, ...list.map((d) => ({ value: d.id, label: d.label }))];

const shownOf = (id: string, list: readonly VoiceDevice[]) => (list.some((d) => d.id === id) ? id : DEFAULT_DEVICE);

function refusal(err: unknown, what: string): string {
  const name = (err as { name?: string } | null)?.name;
  if (name === 'NotAllowedError') return `not allowed: the browser blocked the ${what}`;
  if (name === 'NotFoundError') return `not found: no ${what} is plugged in`;
  return `not available: the ${what} could not be opened`;
}

export function VoiceTab() {
  const devices = useAtomValue(voiceDevicesAtom);
  const input = useAtomValue(voiceInputAtom);
  const output = useAtomValue(voiceOutputAtom);
  const camera = useAtomValue(voiceCameraAtom);
  const [note, setNote] = useState('');
  const [asks, setAsks] = useState(0);
  const [held, setHeld] = useState(false);

  useEffect(() => {
    void refreshVoiceDevices();
    navigator.permissions
      ?.query({ name: 'microphone' as PermissionName })
      .then((p) => p.state === 'granted' && setAsks((n) => n || 1))
      .catch(() => undefined);
  }, []);

  const ask = asks || (devices.micNamed ? 1 : 0);

  useEffect(() => {
    if (!ask) return;
    let gone = false;
    let got = false;
    holdVoiceMic().then(
      () => {
        if (gone) return releaseVoiceMic();
        got = true;
        setNote('');
        setHeld(true);
        void refreshVoiceDevices();
      },
      (err: unknown) => !gone && setNote(refusal(err, 'mic'))
    );
    return () => {
      gone = true;
      if (got) releaseVoiceMic();
      setHeld(false);
    };
  }, [ask]);

  function allow() {
    setNote('');
    setAsks((n) => n + 1);
  }

  return (
    <div className="divide-y divide-primaryStroke">
      <div className="grid grid-cols-1 divide-y divide-primaryStroke py-4 first:pt-0 last:pb-0 sm:grid-cols-2 sm:divide-x sm:divide-y-0">
        <div className="min-w-0 pb-4 sm:pb-0 sm:pr-4">
          <Block title="input" tip="the mic a voice call talks with">
            <div className="flex flex-col gap-3">
              {!devices.micNamed && (
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                  <Button id="voice-allow-mic" size="sm" variant="outline" onClick={allow}>
                    allow mic
                  </Button>
                  <span className="text-sm text-textTertiary">the browser names the devices once the mic is allowed</span>
                </div>
              )}
              <div className="flex flex-col gap-1">
                <span aria-hidden className="text-sm font-semibold text-textSecondary">
                  microphone
                </span>
                <Select
                  id="voice-input"
                  label="microphone"
                  value={shownOf(input, devices.inputs)}
                  options={optionsOf(devices.inputs)}
                  onChange={setVoiceInput}
                  className="w-full min-w-0"
                />
              </div>
              {held && <InputMeter />}
              <Status id="voice-input-note" text={note} quiet />
            </div>
          </Block>
        </div>

        <div className="min-w-0 pt-4 sm:pl-4 sm:pt-0">
          <Block title="output" tip="the speakers a voice call plays through">
            <div className="flex flex-col gap-1">
              <span aria-hidden className="text-sm font-semibold text-textSecondary">
                speakers
              </span>
              <div className="flex items-center gap-2">
                <Tooltip content={SINK_SUPPORTED ? null : `not supported in ${HERE}`}>
                  <Select
                    id="voice-output"
                    label="speakers"
                    value={SINK_SUPPORTED ? shownOf(output, devices.outputs) : DEFAULT_DEVICE}
                    options={optionsOf(SINK_SUPPORTED ? devices.outputs : [])}
                    onChange={setVoiceOutput}
                    disabled={!SINK_SUPPORTED}
                    className="min-w-0 flex-1"
                  />
                </Tooltip>
                <Button id="voice-test-output" size="sm" onClick={() => void playTestTone().catch(() => undefined)}>
                  test
                </Button>
              </div>
            </div>
          </Block>
        </div>
      </div>

      <InputProcessing />
      <InputMode held={held} />

      <Block title="video" tip="the camera a voice call shows when you turn it on">
        <CameraPreview deviceId={camera}>
          <CameraList id="voice-camera" value={shownOf(camera, devices.cameras)} options={optionsOf(devices.cameras)} onChange={setVoiceCamera} />
        </CameraPreview>
      </Block>
    </div>
  );
}

function InputMeter() {
  const mode = useAtomValue(voiceModeAtom);
  const gateDb = useAtomValue(voiceGateAtom);
  const root = useRef<HTMLDivElement>(null);
  const fill = useRef<HTMLDivElement>(null);
  const gate = mode === 'activity' && gateDb > FLOOR_DB ? gateFraction(gateDb) : 0;

  useEffect(() => {
    let frame = 0;
    let shownPct = -1;
    let shownOpen: boolean | null = null;
    const paint = (now: number) => {
      const level = readVoiceMicLevel(now);
      if (fill.current) fill.current.style.transform = `scaleX(${level})`;
      const pct = Math.round(level * 100);
      if (pct !== shownPct) {
        shownPct = pct;
        root.current?.setAttribute('aria-valuenow', String(pct));
      }
      const open = level >= gate;
      if (open !== shownOpen) {
        shownOpen = open;
        fill.current?.toggleAttribute('data-open', open && gate > 0);
      }
      frame = requestAnimationFrame(paint);
    };
    frame = requestAnimationFrame(paint);
    return () => cancelAnimationFrame(frame);
  }, [gate]);

  return (
    <div
      ref={root}
      id="voice-input-level"
      role="meter"
      aria-label="mic level"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={0}
      className="relative h-2 w-full overflow-hidden rounded-control border border-primaryStroke bg-background"
    >
      <div ref={fill} className="h-full w-full origin-left scale-x-0 bg-primaryBlue data-[open]:bg-increase" />
      {gate > 0 && <div id="voice-input-gate" aria-hidden className="absolute inset-y-0 w-0.5 -translate-x-1/2 bg-textPrimary" style={{ left: `${gate * 100}%` }} />}
    </div>
  );
}

function Toggle({ id, label, tip, checked, onChange }: { id: string; label: string; tip: string; checked: boolean; onChange: (on: boolean) => void }) {
  return (
    <div className="flex items-center justify-between gap-4 py-1.5">
      <span className="flex items-center gap-2 text-sm font-semibold text-textPrimary">
        <label htmlFor={id}>{label}</label>
        <Info tip={tip} />
      </span>
      <input id={id} type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} className={CHECKBOX} />
    </div>
  );
}

function InputProcessing() {
  const isolation = useAtomValue(voiceIsolationAtom);
  const failed = useAtomValue(voiceIsolationFailedAtom);
  const echo = useAtomValue(voiceEchoCancellationAtom);
  const autoGain = useAtomValue(voiceAutoGainAtom);
  return (
    <Block id="voice-processing" title="input processing">
      <div className="flex flex-col">
        <Toggle
          id="voice-isolation"
          label="voice isolation"
          tip="strong noise removal (rnnoise): keyboards, fans, the street. your voice only. the browser's own noise suppression is off while it is on"
          checked={isolation}
          onChange={setVoiceIsolation}
        />
        {isolation && failed && <Status id="voice-isolation-note" text={`voice isolation could not start in ${HERE}: the built in noise suppression is used`} quiet />}
        <Toggle
          id="voice-echo"
          label="echo cancellation"
          tip="takes out what your speakers play, so the others do not hear themselves"
          checked={echo}
          onChange={setVoiceEchoCancellation}
        />
        <Toggle
          id="voice-auto-gain"
          label="auto gain"
          tip="evens out your volume: louder when you are quiet or far from the mic"
          checked={autoGain}
          onChange={setVoiceAutoGain}
        />
      </div>
    </Block>
  );
}

const MODES: { mode: VoiceMode; label: string }[] = [
  { mode: 'activity', label: 'voice activity' },
  { mode: 'ptt', label: 'push to talk' }
];

function InputMode({ held }: { held: boolean }) {
  const mode = useAtomValue(voiceModeAtom);
  const gateDb = useAtomValue(voiceGateAtom);
  const key = useAtomValue(voicePttKeyAtom);
  const delay = useAtomValue(voicePttDelayAtom);
  return (
    <Block id="voice-mode" title="input mode">
      <div className="flex flex-col gap-3">
        <div role="radiogroup" aria-label="input mode" className="flex flex-wrap gap-2">
          {MODES.map((m) => (
            <Button
              key={m.mode}
              id={`voice-mode-${m.mode}`}
              size="sm"
              role="radio"
              aria-checked={mode === m.mode}
              onClick={() => setVoiceMode(m.mode)}
              className={cn(mode === m.mode && 'border-primaryBlue text-primaryBlue')}
            >
              {m.label}
            </Button>
          ))}
        </div>
        {mode === 'activity' ? (
          <div className="flex flex-col gap-1">
            <div className="flex items-center justify-between gap-2">
              <span className="text-sm font-semibold text-textSecondary">input sensitivity</span>
              <span id="voice-gate-value" className="text-sm tabular-nums text-textTertiary">
                {gateDb <= FLOOR_DB ? 'always on' : `${gateDb} dB`}
              </span>
            </div>
            <Slider
              id="voice-gate"
              tone="thin"
              ariaLabel="input sensitivity"
              min={FLOOR_DB}
              max={0}
              step={1}
              value={gateDb}
              format={(v) => (v <= FLOOR_DB ? 'always on' : `${v} dB`)}
              describedBy="voice-gate-hint"
              onChange={setVoiceGate}
              className="max-md:h-11"
            />
            {held && (
              <LevelMeter id="voice-gate-level" label="mic" read={readVoiceMicLevel} mark={gateFraction(gateDb)} markId="voice-gate-mark" className="flex-none" />
            )}
            <p id="voice-gate-hint" className="text-sm text-textTertiary">
              the mic opens when you are louder than the mark on the meter. all the way left: always open
            </p>
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5">
              <span className="text-sm font-semibold text-textSecondary">key</span>
              <KeyRecorder code={key} onPick={setVoicePttKey} />
            </div>
            <div className="flex flex-col gap-1">
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-semibold text-textSecondary">release delay</span>
                <span id="voice-ptt-delay-value" className="text-sm tabular-nums text-textTertiary">
                  {delay} ms
                </span>
              </div>
              <Slider
                id="voice-ptt-delay"
                tone="thin"
                ariaLabel="release delay"
                min={0}
                max={PTT_DELAY_MAX}
                step={50}
                value={delay}
                format={(v) => `${v} ms`}
                onChange={setVoicePttDelay}
                className="max-md:h-11"
              />
            </div>
            <p id="voice-ptt-note" className="text-sm text-textTertiary">
              works only while this tab has the focus: the browser hears no key pressed in another window. typing in a box never talks
            </p>
          </div>
        )}
      </div>
    </Block>
  );
}

function KeyRecorder({ code, onPick }: { code: string; onPick: (code: string) => void }) {
  const [listening, setListening] = useState(false);

  useEffect(() => {
    if (!listening) return;
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.code === 'Escape' || !e.code) return setListening(false);
      onPick(e.code);
      setListening(false);
    };
    const stop = () => setListening(false);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('blur', stop);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('blur', stop);
    };
  }, [listening, onPick]);

  return (
    <Button
      id="voice-ptt-key"
      size="sm"
      aria-label={listening ? 'press a key, esc to cancel' : `push to talk key: ${keyName(code)}, change`}
      aria-pressed={listening}
      onClick={() => setListening((on) => !on)}
      onBlur={() => setListening(false)}
      className={cn('min-w-24 justify-center font-mono text-base', listening && 'border-primaryBlue font-sans text-sm text-primaryBlue')}
    >
      {listening ? 'press a key' : keyName(code)}
    </Button>
  );
}

function CameraPreview({ deviceId, children }: { deviceId: string; children: ReactNode }) {
  const video = useRef<HTMLVideoElement>(null);
  const [on, setOn] = useState(false);
  const [note, setNote] = useState('');

  useEffect(() => {
    if (!on) return;
    let stream: MediaStream | null = null;
    let gone = false;
    openVoiceCamera(deviceId).then(
      (s) => {
        if (gone) {
          for (const t of s.getTracks()) t.stop();
          return;
        }
        stream = s;
        if (video.current) video.current.srcObject = s;
        void refreshVoiceDevices();
      },
      (err: unknown) => {
        if (gone) return;
        setNote(refusal(err, 'camera'));
        setOn(false);
      }
    );
    return () => {
      gone = true;
      for (const t of stream?.getTracks() ?? []) t.stop();
      if (video.current) video.current.srcObject = null;
    };
  }, [on, deviceId]);

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:gap-4">
        <div className="relative aspect-video w-full shrink-0 overflow-hidden rounded-card border border-primaryStroke bg-background sm:w-64">
          {on ? (
            <>
              <video
                ref={video}
                id="voice-camera-video"
                autoPlay
                muted
                playsInline
                aria-label="camera preview"
                className="absolute inset-0 h-full w-full object-cover"
              />
              <Button
                id="voice-camera-stop"
                size="sm"
                onClick={() => setOn(false)}
                className="absolute bottom-2 right-2 gap-1.5 px-2.5 py-1 text-[13px] leading-[18px] max-md:min-h-0"
              >
                <RiStopFill aria-hidden size={14} />
                stop
              </Button>
            </>
          ) : (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-textTertiary">
              <RiCameraOffLine aria-hidden size={28} />
              <Button
                id="voice-camera-preview"
                size="sm"
                onClick={() => {
                  setNote('');
                  setOn(true);
                }}
              >
                preview
              </Button>
            </div>
          )}
        </div>
        {children}
      </div>
      {note && <Status id="voice-camera-note" text={note} quiet />}
    </div>
  );
}

interface CameraOption {
  value: string;
  label: string;
}

function CameraList({ id, value, options, onChange }: { id: string; value: string; options: readonly CameraOption[]; onChange: (value: string) => void }) {
  const list = useRef<HTMLDivElement>(null);
  const chosen = Math.max(
    0,
    options.findIndex((o) => o.value === value)
  );
  const [active, setActive] = useState(-1);

  const reveal = (i: number, center: boolean) => {
    const el = list.current;
    const row = el?.querySelectorAll<HTMLElement>('[role="option"]')[i];
    if (!el || !row) return;
    if (center) {
      el.scrollTop = row.offsetTop - (el.clientHeight - row.offsetHeight) / 2;
      return;
    }
    if (row.offsetTop < el.scrollTop) el.scrollTop = row.offsetTop;
    else if (row.offsetTop + row.offsetHeight > el.scrollTop + el.clientHeight) el.scrollTop = row.offsetTop + row.offsetHeight - el.clientHeight;
  };

  useLayoutEffect(() => {
    const el = list.current;
    const row = el?.querySelectorAll<HTMLElement>('[role="option"]')[chosen];
    if (!el || !row) return;
    if (row.offsetTop < el.scrollTop || row.offsetTop + row.offsetHeight > el.scrollTop + el.clientHeight) reveal(chosen, true);
  }, [chosen, options.length]);

  const move = (i: number) => {
    const next = Math.min(options.length - 1, Math.max(0, i));
    setActive(next);
    reveal(next, false);
  };

  const onKey = (e: KeyEvent<HTMLDivElement>) => {
    const at = active < 0 ? chosen : active;
    if (e.key === 'ArrowDown') move(at + 1);
    else if (e.key === 'ArrowUp') move(at - 1);
    else if (e.key === 'Home') move(0);
    else if (e.key === 'End') move(options.length - 1);
    else if (e.key === 'Enter' || e.key === ' ') {
      const pick = options[at];
      if (pick) onChange(pick.value);
    } else return;
    e.preventDefault();
  };

  return (
    <div
      ref={list}
      id={id}
      role="listbox"
      aria-label="camera"
      tabIndex={0}
      aria-activedescendant={active < 0 ? undefined : `${id}-${active}`}
      onFocus={() => setActive(chosen)}
      onBlur={() => setActive(-1)}
      onKeyDown={onKey}
      className="relative h-[146px] w-full min-w-0 overflow-y-auto overflow-x-hidden overscroll-contain rounded-card border border-primaryStroke bg-background focus-visible:border-primaryBlue focus-visible:outline-none sm:h-36 sm:flex-1"
    >
      {options.map((o, i) => (
        <CameraRow
          key={o.value}
          id={`${id}-${i}`}
          label={o.label}
          selected={i === chosen}
          active={i === active}
          onPick={() => {
            setActive(i);
            onChange(o.value);
          }}
        />
      ))}
      {Array.from({ length: Math.max(0, 3 - options.length) }, (_, i) => (
        <div key={`blank-${i}`} aria-hidden className="h-12 border-b border-primaryStroke last:border-b-0 sm:h-[calc(142px/3)]" />
      ))}
    </div>
  );
}

function CameraRow({ id, label, selected, active, onPick }: { id: string; label: string; selected: boolean; active: boolean; onPick: () => void }) {
  const name = useRef<HTMLSpanElement>(null);
  const [cut, setCut] = useState(false);

  useLayoutEffect(() => {
    const el = name.current;
    if (!el) return;
    const check = () => setCut(el.scrollWidth > el.clientWidth);
    check();
    const observer = new ResizeObserver(check);
    observer.observe(el);
    return () => observer.disconnect();
  }, [label]);

  return (
    <Tooltip content={cut ? label : null} className="max-w-xs whitespace-normal break-words">
      <div
        id={id}
        role="option"
        aria-selected={selected}
        onMouseDown={(e) => e.preventDefault()}
        onClick={onPick}
        className={cn(
          'flex h-12 cursor-pointer select-none items-center gap-2 whitespace-nowrap border-b border-primaryStroke px-3 text-sm transition-colors duration-150 last:border-b-0 sm:h-[calc(142px/3)]',
          selected
            ? 'bg-primaryBlue/10 text-primaryBlue'
            : active
              ? 'bg-backgroundTertiary text-textPrimary'
              : 'text-textSecondary hover:bg-backgroundTertiary hover:text-textPrimary'
        )}
      >
        <RiCameraLine aria-hidden size={16} className={cn('shrink-0', !selected && 'text-textTertiary')} />
        <span ref={name} className="min-w-0 flex-1 truncate">
          {label}
        </span>
      </div>
    </Tooltip>
  );
}
