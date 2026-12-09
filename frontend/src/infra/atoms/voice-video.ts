import { atom } from 'jotai';

import { store } from '@/infra/store';
import { cameraMoved, cameraOpensAgain, type SeatState, stateToSend, stateWait, videoAsk, videoFailWord, videoLabels } from '@/infra/voice-mic';
import { trimOffer } from '@/infra/voice-offer';

import { openVoiceCamera, voiceCameraAtom, type VoiceSeat } from './voice-atoms';

export type VideoKind = 'camera' | 'screen';

export interface VoicePicture {
  seat: number;
  user: string;
  kind: VideoKind;
  stream: MediaStream;
}

export const voicePicturesAtom = atom<VoicePicture[]>([]);
export const voiceLocalVideoAtom = atom<{ camera: MediaStream | null; screen: MediaStream | null }>({ camera: null, screen: null });
export const voiceVideoErrorAtom = atom('');

export const SCREEN_SUPPORTED = typeof navigator !== 'undefined' && !!navigator.mediaDevices && 'getDisplayMedia' in navigator.mediaDevices;

const CAMERA: MediaTrackConstraints = { width: { ideal: 640, max: 640 }, height: { ideal: 360, max: 360 }, frameRate: { ideal: 24, max: 24 } };
const SCREEN: MediaTrackConstraints = { width: { max: 1920 }, height: { max: 1080 }, frameRate: { ideal: 15, max: 15 } };
const ENCODING: Record<VideoKind, RTCRtpEncodingParameters> = {
  camera: { maxBitrate: 600_000, maxFramerate: 24 },
  screen: { maxBitrate: 1_500_000, maxFramerate: 15 }
};
const ANSWER_MS = 10_000;
const UNANSWERED = new Error('no answer');

interface Wire {
  pc: RTCPeerConnection;
  send: (frame: object) => void;
  fail: (error: string) => void;
}

let wire: Wire | null = null;
const sending: Record<VideoKind, RTCRtpTransceiver | null> = { camera: null, screen: null };
let seeing: RTCRtpTransceiver[] = [];
let chain: Promise<void> = Promise.resolve();
let waiting: ((sdp: string) => void) | null = null;
const streams = new Map<string, MediaStream>();
const opening: Record<VideoKind, boolean> = { camera: false, screen: false };
const offHeld: Record<VideoKind, boolean> = { camera: false, screen: false };
let stating: { latest: SeatState | null; sent: SeatState | null; sentAt: number | null; timer: ReturnType<typeof setTimeout> | undefined } = {
  latest: null,
  sent: null,
  sentAt: null,
  timer: undefined
};

function vp8Only(t: RTCRtpTransceiver): void {
  const codecs = (RTCRtpReceiver.getCapabilities?.('video')?.codecs ?? []).filter((c) => /^video\/vp8$/i.test(c.mimeType));
  if (codecs.length && 'setCodecPreferences' in t) {
    try {
      t.setCodecPreferences(codecs);
    } catch {}
  }
}

export function startVideo(pc: RTCPeerConnection, send: (frame: object) => void, fail: (error: string) => void): void {
  wire = { pc, send, fail };
  chain = Promise.resolve();
  waiting = null;
  forgetState();
  const screen = local('screen');
  if (!screen) return;
  const [track] = screen.getVideoTracks();
  if (!track || track.readyState !== 'live') {
    void turnOff('screen');
    return;
  }
  sendOn(pc, 'screen', screen, track);
  void offer();
}

export function stopVideo(keepScreen = false): void {
  wire = null;
  forgetState();
  waiting = null;
  chain = Promise.resolve();
  seeing = [];
  streams.clear();
  const screen = local('screen');
  const kept = keepScreen && screen?.getVideoTracks().some((t) => t.readyState === 'live') ? screen : null;
  for (const kind of ['camera', 'screen'] as const) {
    const stream = local(kind);
    if (stream !== kept) for (const t of stream?.getTracks() ?? []) t.stop();
    sending[kind] = null;
    opening[kind] = false;
    offHeld[kind] = false;
  }
  store.set(voiceLocalVideoAtom, { camera: null, screen: kept });
  store.set(voicePicturesAtom, []);
  store.set(voiceVideoErrorAtom, '');
}

const local = (kind: VideoKind) => store.get(voiceLocalVideoAtom)[kind];

export function takeVideoAnswer(sdp: string): boolean {
  if (!waiting) return false;
  const done = waiting;
  waiting = null;
  done(sdp);
  return true;
}

function offer(): Promise<void> {
  const w = wire;
  chain = chain.then(async () => {
    if (!w || wire !== w) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await w.pc.setLocalDescription(await w.pc.createOffer());
      const answered = new Promise<string>((done, fail) => {
        waiting = done;
        timer = setTimeout(() => fail(UNANSWERED), ANSWER_MS);
      });
      w.send({ sdp: trimOffer(w.pc.localDescription?.sdp ?? ''), video: videoLabels(sending) });
      const sdp = await answered;
      if (wire !== w) return;
      await w.pc.setRemoteDescription({ type: 'answer', sdp });
    } catch (err) {
      if (wire === w) w.fail(videoFailWord(err === UNANSWERED));
    } finally {
      clearTimeout(timer);
    }
  });
  return chain;
}

export function videoSeats(seats: readonly VoiceSeat[]): void {
  const w = wire;
  if (!w) return;
  const wanted = seats.reduce((n, s) => n + (s.video?.length ?? 0), 0);
  if (wanted > seeing.length) {
    while (seeing.length < wanted) {
      const t = w.pc.addTransceiver('video', { direction: 'recvonly' });
      vp8Only(t);
      seeing.push(t);
    }
    void offer();
  }
  const byMid = new Map(w.pc.getTransceivers().map((t) => [t.mid, t]));
  const pictures: VoicePicture[] = [];
  for (const s of seats) {
    for (const p of s.video ?? []) {
      const t = p.mid ? byMid.get(p.mid) : undefined;
      if (!t || !p.mid) continue;
      let stream = streams.get(p.mid);
      if (!stream) {
        stream = new MediaStream([t.receiver.track]);
        streams.set(p.mid, stream);
      }
      pictures.push({ seat: s.seat, user: s.user, kind: p.kind, stream });
    }
  }
  const was = store.get(voicePicturesAtom);
  const same = was.length === pictures.length && was.every((p, i) => p.seat === pictures[i]?.seat && p.kind === pictures[i]?.kind && p.stream === pictures[i]?.stream);
  if (!same) store.set(voicePicturesAtom, pictures);
}

function forgetState(): void {
  clearTimeout(stating.timer);
  stating = { latest: null, sent: null, sentAt: null, timer: undefined };
}

function sendState(): void {
  stating.timer = undefined;
  const next = stateToSend(stating.sent, stating.latest);
  stating.latest = null;
  if (!wire || !next) return;
  wire.send({ state: next });
  stating.sent = next;
  stating.sentAt = Date.now();
}

export function sayVoiceState(mute: boolean, deaf: boolean): void {
  if (!wire) return;
  stating.latest = { mute, deaf };
  clearTimeout(stating.timer);
  const wait = stateWait(Date.now(), stating.sentAt);
  if (wait <= 0) sendState();
  else stating.timer = setTimeout(sendState, wait);
}

function refusal(err: unknown, kind: VideoKind): string {
  const name = (err as { name?: string } | null)?.name;
  if (name === 'NotAllowedError') return kind === 'camera' ? 'camera not allowed: allow it in the browser' : 'screen share was cancelled';
  if (name === 'NotFoundError') return 'no camera is plugged in';
  return kind === 'camera' ? 'the camera could not be opened' : 'the screen could not be shared';
}

async function open(kind: VideoKind): Promise<MediaStream> {
  if (kind === 'camera') return openVoiceCamera(store.get(voiceCameraAtom), CAMERA);
  return navigator.mediaDevices.getDisplayMedia({ video: SCREEN, audio: false });
}

function sendOn(pc: RTCPeerConnection, kind: VideoKind, stream: MediaStream, track: MediaStreamTrack): void {
  const t = pc.addTransceiver(track, { direction: 'sendonly', streams: [stream], sendEncodings: [ENCODING[kind]] });
  vp8Only(t);
  sending[kind] = t;
}

async function turnOff(kind: VideoKind): Promise<void> {
  const stream = local(kind);
  if (!stream) return;
  for (const t of stream.getTracks()) t.stop();
  store.set(voiceLocalVideoAtom, { ...store.get(voiceLocalVideoAtom), [kind]: null });
  const t = sending[kind];
  if (t) {
    await t.sender.replaceTrack(null).catch(() => undefined);
    t.direction = 'inactive';
    await offer();
  }
}

export async function setVoiceVideo(kind: VideoKind, on: boolean): Promise<void> {
  const w = wire;
  const ask = videoAsk(opening[kind], on, !!local(kind));
  if (ask === 'hold' || ask === 'keep') {
    offHeld[kind] = ask === 'hold';
    return;
  }
  if (w) store.set(voiceVideoErrorAtom, '');
  if (ask === 'off') return turnOff(kind);
  if (ask !== 'on' || !w) return;
  opening[kind] = true;
  const picked = store.get(voiceCameraAtom);
  let stream: MediaStream;
  try {
    stream = await open(kind);
  } catch (err) {
    if (wire !== w) return;
    opening[kind] = false;
    offHeld[kind] = false;
    store.set(voiceVideoErrorAtom, refusal(err, kind));
    return;
  }
  const [track] = stream.getVideoTracks();
  if (wire !== w) {
    for (const t of stream.getTracks()) t.stop();
    return;
  }
  opening[kind] = false;
  const off = offHeld[kind];
  offHeld[kind] = false;
  if (off || !track) {
    for (const t of stream.getTracks()) t.stop();
    return;
  }
  if (kind === 'screen') track.contentHint = 'detail';
  track.addEventListener('ended', () => {
    if (local(kind) === stream) void setVoiceVideo(kind, false);
  });
  store.set(voiceLocalVideoAtom, { ...store.get(voiceLocalVideoAtom), [kind]: stream });
  const was = sending[kind];
  if (was) {
    await was.sender.replaceTrack(track).catch(() => undefined);
    was.direction = 'sendonly';
  } else {
    sendOn(w.pc, kind, stream, track);
  }
  await offer();
  if (kind === 'camera' && cameraMoved(picked, store.get(voiceCameraAtom))) await switchVoiceCamera();
}

export async function switchVoiceCamera(): Promise<void> {
  const w = wire;
  const t = sending.camera;
  const was = local('camera');
  if (!w || !t || !was || opening.camera) return;
  opening.camera = true;
  let picked = store.get(voiceCameraAtom);
  let stream: MediaStream | null = null;
  let refused: unknown = null;
  let stopped = false;
  try {
    stream = await open('camera');
  } catch (err) {
    refused = err;
    if (wire === w && cameraOpensAgain(err)) {
      for (const x of was.getTracks()) x.stop();
      stopped = true;
      picked = store.get(voiceCameraAtom);
      stream = await open('camera').catch((again: unknown) => {
        refused = again;
        return null;
      });
    }
  }
  if (wire !== w) {
    for (const x of stream?.getTracks() ?? []) x.stop();
    return;
  }
  opening.camera = false;
  const off = offHeld.camera;
  offHeld.camera = false;
  const [track] = stream?.getVideoTracks() ?? [];
  if (off || !stream || !track) {
    for (const x of stream?.getTracks() ?? []) x.stop();
    if (!off && stopped) store.set(voiceVideoErrorAtom, refusal(refused, 'camera'));
    if (off || stopped) await turnOff('camera');
    return;
  }
  track.addEventListener('ended', () => {
    if (local('camera') === stream) void setVoiceVideo('camera', false);
  });
  await t.sender.replaceTrack(track).catch(() => undefined);
  for (const x of was.getTracks()) x.stop();
  store.set(voiceLocalVideoAtom, { ...store.get(voiceLocalVideoAtom), camera: stream });
  if (cameraMoved(picked, store.get(voiceCameraAtom))) await switchVoiceCamera();
}
