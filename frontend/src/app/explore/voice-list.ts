import type { VoiceMember } from '@/infra/api';

export const VOICE_LIST_MAX = 6;
export const VOICE_LIST_FOLDED = 5;

export function voiceList(people: readonly VoiceMember[], me: string | null, seated: readonly string[] | null): VoiceMember[] {
  const listed = [...people];
  if (seated) {
    const known = new Set(listed.map((p) => p.name));
    for (const name of seated) {
      if (!name || known.has(name)) continue;
      known.add(name);
      listed.push({ name, uid: '', since: Number.MAX_SAFE_INTEGER });
    }
  }
  const mine = me ? listed.filter((p) => p.name === me) : [];
  return [...mine, ...listed.filter((p) => p.name !== me)];
}

export function foldVoiceList<T>(list: readonly T[], open: boolean): { shown: readonly T[]; hidden: number } {
  if (list.length <= VOICE_LIST_MAX || open) return { shown: list, hidden: 0 };
  return { shown: list.slice(0, VOICE_LIST_FOLDED), hidden: list.length - VOICE_LIST_FOLDED };
}
