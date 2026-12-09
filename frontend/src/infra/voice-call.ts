import type { VoiceCall } from '@/infra/atoms/voice-state';

type Place = Pick<VoiceCall, 'phase' | 'server' | 'channel'>;
type Rows = Record<string, { name: string; muted?: boolean }[]>;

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

export function callWaitWord(call: Pick<VoiceCall, 'phase' | 'linked' | 'retry'>): string | null {
  if (call.phase === 'joining' && call.retry > 0) return 'retrying…';
  if (call.phase === 'joining' || !call.linked) return 'connecting…';
  return null;
}

export function voiceAfterRename(voice: string | null, renamed: { from: string; to: string } | null): string | null {
  return renamed && voice !== null && voice === renamed.from && renamed.to !== renamed.from ? renamed.to : null;
}

export function serverMutedIn(voice: Rows | undefined, me: string): boolean {
  return me !== '' && Object.values(voice ?? {}).some((people) => people.some((p) => p.name === me && !!p.muted));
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
