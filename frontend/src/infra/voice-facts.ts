import type { GroupRoom, VoiceMember } from '@/infra/api';
import type { GroupChange } from '@/infra/frames';

export function withoutVoice(voice: Record<string, VoiceMember[]>, out: (p: VoiceMember, channel: string) => boolean): Record<string, VoiceMember[]> {
  const next: Record<string, VoiceMember[]> = {};
  for (const [channel, people] of Object.entries(voice)) {
    const left = people.filter((p) => !out(p, channel));
    if (left.length > 0) next[channel] = left;
  }
  return next;
}

export function voiceAvatar(room: Pick<GroupRoom, 'voice' | 'roster'>, name: string): number | null {
  for (const people of Object.values(room.voice ?? {})) {
    const version = people.find((p) => p.name === name)?.avatar;
    if (version != null) return version;
  }
  return room.roster?.find((m) => m.name === name)?.avatar ?? null;
}

export function withVoiceChange(room: GroupRoom, change: GroupChange): GroupRoom | null {
  switch (change.what) {
    case 'voice': {
      const voice = withoutVoice(room.voice ?? {}, (p) => p.uid === change.uid);
      const came: VoiceMember = { name: change.who, uid: change.uid, since: Date.now(), muted: change.muted, avatar: change.avatar };
      const kept = (room.voice?.[change.channel] ?? []).find((p) => p.uid === change.uid);
      if ((room.channels ?? []).some((c) => c.name === change.channel)) voice[change.channel] = [...(voice[change.channel] ?? []), kept ?? came];
      return { ...room, voice };
    }
    case 'voice_left':
      return room.voice ? { ...room, voice: withoutVoice(room.voice, (p) => p.uid === change.uid) } : null;
    case 'voice_mute': {
      if (!room.voice) return null;
      const voice: Record<string, VoiceMember[]> = {};
      for (const [channel, people] of Object.entries(room.voice)) voice[channel] = people.map((p) => (p.uid === change.uid ? { ...p, muted: change.muted } : p));
      return { ...room, voice };
    }
    default:
      return null;
  }
}

export function replaysOnLoad(change: GroupChange): boolean {
  return change.what === 'voice' || change.what === 'voice_left' || change.what === 'voice_mute' || change.what === 'channel_renamed';
}

function nameNow(room: GroupRoom, channel: string, later: GroupChange[]): string {
  if ((room.channels ?? []).some((c) => c.name === channel)) return channel;
  let name = channel;
  for (const change of later) if (change.what === 'channel_renamed' && change.channel === name) name = change.name;
  return name;
}

export function replayVoice(room: GroupRoom, heard: GroupChange[]): GroupRoom {
  let next = room;
  heard.forEach((change, i) => {
    const fact = change.what === 'voice' ? { ...change, channel: nameNow(room, change.channel, heard.slice(i + 1)) } : change;
    next = withVoiceChange(next, fact) ?? next;
  });
  return next;
}
