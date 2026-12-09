import type { VoiceMember } from '@/infra/api';

export const VOICE_LIST_MAX = 6;
export const VOICE_LIST_FOLDED = 5;

export interface Seated {
  user: string;
  uid?: string | null;
}

type Listed = Pick<VoiceMember, 'name' | 'uid'>;

export function isMine(p: Listed, me: string | null, myUid?: string | null): boolean {
  return (!!myUid && p.uid === myUid) || (!!me && p.name === me);
}

export function seatOf<T extends Seated>(seats: readonly T[], p: Listed): T | undefined {
  return (p.uid ? seats.find((s) => s.uid === p.uid) : undefined) ?? seats.find((s) => s.user === p.name);
}

export function voiceList(people: readonly VoiceMember[], me: string | null, seated: readonly Seated[] | null, myUid?: string | null): VoiceMember[] {
  const listed = [...people];
  if (seated) {
    const known = new Set(listed.map((p) => p.name));
    const uids = new Set(listed.flatMap((p) => (p.uid ? [p.uid] : [])));
    for (const { user, uid } of seated) {
      if (!user || known.has(user) || (uid && uids.has(uid))) continue;
      known.add(user);
      if (uid) uids.add(uid);
      listed.push({ name: user, uid: '', since: Number.MAX_SAFE_INTEGER });
    }
  }
  const mine = listed.filter((p) => isMine(p, me, myUid));
  return [...mine, ...listed.filter((p) => !isMine(p, me, myUid))];
}

export function foldVoiceList<T>(list: readonly T[], open: boolean): { shown: readonly T[]; hidden: number } {
  if (list.length <= VOICE_LIST_MAX || open) return { shown: list, hidden: 0 };
  return { shown: list.slice(0, VOICE_LIST_FOLDED), hidden: list.length - VOICE_LIST_FOLDED };
}
