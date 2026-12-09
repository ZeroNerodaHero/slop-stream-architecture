const FINAL = [
  'no audio path',
  'room full',
  'too many voice peers',
  'voice is not open',
  'not allowed',
  'notallowederror',
  'notfounderror',
  'notreadableerror',
  'unauthorized',
  'disconnected',
  'replaced',
  'too many frames'
];

export function retryable(error: string, status?: number): boolean {
  if (status !== undefined && status >= 400 && status < 500) return false;
  const said = error.toLowerCase();
  return !FINAL.some((word) => said.includes(word));
}

export const RETRY_MS: readonly number[] = [1000, 2000, 4000, 8000];
export const REJOIN_EVERY_MS = 10_000;
export const REJOIN_FOR_MS = 120_000;
export const PARK_FOR_MS = 600_000;
export const REJOIN_GAP_MS = 30_000;
export const REJOIN_UNLINKED = 'voice dropped before the audio connected';
export const SLEPT = 'voice dropped: the device slept';
export const VIDEO_UNANSWERED = 'voice dropped: no answer to a video offer';
export const VIDEO_FAILED = 'video failed: the offer was not taken';

export function retryDelay(retry: number): number | null {
  return RETRY_MS[retry - 1] ?? null;
}

export function dropped(error: string): boolean {
  return error.startsWith('voice dropped') || error === 'voice lost its connection';
}

export function videoFailWord(unanswered: boolean): string {
  return unanswered ? VIDEO_UNANSWERED : VIDEO_FAILED;
}

export interface RetryAsk {
  error: string;
  status?: number;
  retry: number;
  rejoin: boolean;
  online: boolean;
  since: number;
}

export type RetryStep = { kind: 'fail' } | { kind: 'park' } | { kind: 'wait'; ms: number };

export function rejoinsAfterPark(parkedMs: number): boolean {
  return parkedMs <= PARK_FOR_MS;
}

export function retryStep(ask: RetryAsk): RetryStep {
  if (!retryable(ask.error, ask.status)) return { kind: 'fail' };
  if (ask.rejoin && !ask.online) return { kind: 'park' };
  const fast = retryDelay(ask.retry);
  if (fast !== null) return { kind: 'wait', ms: fast };
  if (ask.rejoin && ask.since < REJOIN_FOR_MS) return { kind: 'wait', ms: REJOIN_EVERY_MS };
  return { kind: 'fail' };
}

export function sleptThrough(aliveAt: number, now: number): boolean {
  return aliveAt > 0 && now - aliveAt > PARK_FOR_MS;
}

export function rejoinHold(rejoinedAt: number, now: number): number {
  return Math.min(REJOIN_GAP_MS, Math.max(0, REJOIN_GAP_MS - (now - rejoinedAt)));
}

export function rejoinWord(error: string, rejoin: boolean): string {
  return rejoin && error.toLowerCase().includes('no audio path') ? REJOIN_UNLINKED : error;
}

export interface DropAsk {
  error: string;
  status?: number;
  retry: number;
  linked: boolean;
  online: boolean;
  now: number;
  aliveAt: number;
  rejoinedAt: number;
  rejoinSince: number | null;
}

export interface DropPlan {
  step: RetryStep;
  again: boolean;
  word: string;
  retry: number;
  rejoinedAt: number;
  rejoinSince: number | null;
}

export function dropPlan(ask: DropAsk): DropPlan {
  const asleep = sleptThrough(ask.aliveAt, ask.now);
  const again = !asleep && ask.linked && dropped(ask.error);
  const hold = again ? rejoinHold(ask.rejoinedAt, ask.now) : 0;
  const rejoinedAt = again ? ask.now + hold : ask.rejoinedAt;
  const since = again ? ask.now : ask.rejoinSince;
  const retry = (again ? 0 : ask.retry) + 1;
  const tried = rejoinWord(ask.error, since !== null);
  const asked: RetryStep =
    asleep || (ask.linked && !again)
      ? { kind: 'fail' }
      : retryStep({ error: tried, status: ask.status, retry, rejoin: since !== null, online: ask.online, since: ask.now - (since ?? 0) });
  const step: RetryStep = asked.kind === 'wait' ? { kind: 'wait', ms: Math.max(asked.ms, hold) } : asked;
  const failed = step.kind === 'fail';
  return { step, again, word: failed ? ask.error : tried, retry, rejoinedAt, rejoinSince: failed ? null : since };
}

export function keepsScreen(step: RetryStep): boolean {
  return step.kind !== 'fail';
}

export function videoLabels<K extends string>(lines: Record<K, { mid: string | null } | null>): Record<string, K> {
  const out: Record<string, K> = {};
  for (const kind of Object.keys(lines) as K[]) {
    const mid = lines[kind]?.mid;
    if (mid) out[mid] = kind;
  }
  return out;
}

export type VideoAsk = 'hold' | 'keep' | 'off' | 'on' | 'none';

export function videoAsk(opening: boolean, on: boolean, shown: boolean): VideoAsk {
  if (opening) return on ? 'keep' : 'hold';
  if (on === shown) return 'none';
  return on ? 'on' : 'off';
}

export function cameraOpensAgain(err: unknown): boolean {
  return (err as { name?: string } | null)?.name !== 'NotAllowedError';
}

export function cameraMoved(opened: string, picked: string): boolean {
  return opened !== picked;
}

export function noMic(err: unknown): string {
  const name = (err as { name?: string } | null)?.name || 'Error';
  if (name === 'NotFoundError') return `no microphone (${name}): none was found`;
  if (name === 'NotReadableError') return `no microphone (${name}): another app is using it`;
  return `no microphone (${name}): allow it to talk`;
}

export function voiceFailWords(error: string): string {
  const said = error.toLowerCase();
  if (said.includes('bad offer')) return "the voice server couldn't set up your call.";
  if (said.includes('full')) return 'this channel is full.';
  if (said.includes('no audio path')) return 'your network blocks voice. try another wifi';
  if (said.includes('too many voice peers')) return 'your network has too many in voice.';
  if (said.includes('too many frames')) return 'too many changes at once. join again.';
  if (said.includes('unreachable')) return "the voice server didn't answer.";
  if (said.includes('replaced')) return 'you joined voice somewhere else.';
  if (said.startsWith('timed out')) return 'you are timed out here.';
  if (said.includes('already in voice')) return 'you are in voice elsewhere.';
  if (said.includes('disconnected')) return 'a moderator disconnected you.';
  if (said.includes('notfounderror')) return 'no microphone found.';
  if (said.includes('notreadableerror')) return 'another app is using your mic.';
  if (said.includes('notallowederror') || said.includes('permission')) return 'your browser blocked the mic.';
  return 'something went wrong.';
}

export function micLostAfter(reopened: boolean, rawState: string | undefined): boolean {
  return !reopened && rawState !== undefined && rawState !== 'live';
}

export interface MicSwitches {
  muted: boolean;
  deaf: boolean;
  lost: boolean;
  ptt: boolean;
  held: boolean;
}

export function micOpenOf(s: MicSwitches): boolean {
  if (s.muted || s.deaf || s.lost) return false;
  return !s.ptt || s.held;
}

export function voiceModeOf(kept: unknown, noKeys: boolean): 'activity' | 'ptt' {
  return !noKeys && kept === 'ptt' ? 'ptt' : 'activity';
}

export function modeOffered(mode: 'activity' | 'ptt', noKeys: boolean): boolean {
  return mode !== 'ptt' || !noKeys;
}

export function linesToWake<T extends { paused: boolean }>(phase: string, visible: boolean, lines: readonly T[]): T[] {
  return phase === 'connected' && visible ? lines.filter((line) => line.paused) : [];
}

export function peerDropped(state: string): boolean {
  return state === 'disconnected';
}

export function seatMuted(muted: boolean, lost: boolean): boolean {
  return muted || lost;
}

export interface SeatState {
  mute: boolean;
  deaf: boolean;
}

export const STATE_GAP_MS = 250;
export const STATE_EVERY_MS = 400;

export function stateWait(now: number, sentAt: number | null): number {
  if (sentAt === null) return 0;
  return Math.max(STATE_GAP_MS, sentAt + STATE_EVERY_MS - now);
}

export function stateToSend(sent: SeatState | null, latest: SeatState | null): SeatState | null {
  if (!latest) return null;
  return sent && sent.mute === latest.mute && sent.deaf === latest.deaf ? null : latest;
}

export function plainMic<T extends { noiseSuppression: boolean }>(constraints: T): T {
  return { ...constraints, noiseSuppression: true };
}

export function isolationFailed(isolation: boolean, attached: boolean): boolean {
  return isolation && !attached;
}

export function micLabel(muted: boolean, lost: boolean): string {
  if (lost) return 'mic lost';
  return muted ? 'unmute' : 'mute';
}

export const RESUME_MS = 1500;

export function ctxStalled(state: string | undefined): boolean {
  return state !== undefined && state !== 'running' && state !== 'closed';
}

export function micLostAfterWake(lost: boolean, resumed: boolean, rawState: string | undefined): boolean {
  if (!resumed) return true;
  return lost && rawState !== 'live';
}
