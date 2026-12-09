import type { VoiceCall } from '@/infra/atoms/voice-state';

type Place = Pick<VoiceCall, 'phase' | 'server' | 'channel'>;
type Rows = Record<string, { name: string; uid?: string; muted?: boolean }[]>;

export function callHere(call: Place, server: string, channel: string): boolean {
  return (call.phase === 'joining' || call.phase === 'connected') && call.server === server && call.channel === channel;
}

export function failedHere(call: Place, server: string, channel: string): boolean {
  return call.phase === 'failed' && call.server === server && call.channel === channel;
}

export function failUnseen(call: Pick<VoiceCall, 'phase' | 'acked'>): boolean {
  return call.phase === 'failed' && !call.acked;
}

export function failTitle(everLinked: boolean): string {
  return everLinked ? 'call ended' : 'failed to join';
}

export function callWaitWord(call: Pick<VoiceCall, 'phase' | 'linked' | 'retry'>, dropped = false): string | null {
  if (call.phase === 'joining' && call.retry > 0) return 'retrying…';
  if (call.phase === 'joining' || !call.linked) return 'connecting…';
  return dropped ? 'reconnecting…' : null;
}

export function callBarShown(page: boolean, view: string | null, channel: string): boolean {
  return !page || view !== channel;
}

export function sheetShuts(keyboard: boolean, up: boolean): boolean {
  return keyboard && up;
}

export function drawerPlace(channel: string, view: string | null): string {
  return `${channel}\n${view ?? ''}`;
}

export interface MeterInputs {
  shown: boolean;
  inCall: boolean;
  muted: boolean;
  deaf: boolean;
  serverMuted: boolean;
  lost: boolean;
  ptt: boolean;
  talking: boolean;
}

export function micMetering(s: MeterInputs): boolean {
  return s.shown && s.inCall && !s.muted && !s.deaf && !s.serverMuted && !s.lost && (!s.ptt || s.talking);
}

export function watchingTiles(tiles: readonly { stream: unknown; self: boolean }[]): boolean {
  return tiles.some((t) => !!t.stream && !t.self);
}

export function voiceAfterRename(voice: string | null, renamed: { from: string; to: string } | null): string | null {
  return renamed && voice !== null && voice === renamed.from && renamed.to !== renamed.from ? renamed.to : null;
}

export function serverMutedIn(voice: Rows | undefined, me: string, myUid?: string | null): boolean {
  const mine = (p: Rows[string][number]) => (myUid && p.uid ? p.uid === myUid : p.name === me);
  return me !== '' && Object.values(voice ?? {}).some((people) => people.some((p) => mine(p) && !!p.muted));
}

export interface Signed {
  name: string | null | undefined;
  id: string | null;
}

export function signedAway(was: Signed, now: Signed): boolean {
  if (typeof was.name !== 'string') return false;
  if (typeof now.name !== 'string') return true;
  if (was.id && now.id) return was.id !== now.id;
  return now.name !== was.name;
}

export interface MicInputs {
  muted: boolean;
  lost: boolean;
  deaf: boolean;
  serverMuted: boolean;
}

export function micControlOf(s: MicInputs): { label: string; off: boolean; disabled: boolean } {
  if (s.serverMuted) return { label: 'server muted', off: true, disabled: true };
  if (s.lost) return { label: 'mic lost', off: true, disabled: false };
  return { label: s.muted ? 'unmute' : 'mute', off: s.muted || s.deaf, disabled: false };
}

export function selfSpeaks(micOn: boolean, serverMuted: boolean): boolean {
  return micOn && !serverMuted;
}
