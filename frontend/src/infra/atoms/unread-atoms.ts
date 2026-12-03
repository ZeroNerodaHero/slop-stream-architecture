import { atom } from 'jotai';

import { dmsAtom } from '@/infra/atoms/dm-atoms';
import { myServersAtom } from '@/infra/atoms/groups-atoms';
import { notificationsAtom } from '@/infra/atoms/notification-atoms';
import { roomAtom } from '@/infra/atoms/room-atoms';
import { store } from '@/infra/store';
import { dmUnread, groupUnread, mutesOf } from '@/infra/unread';

export const groupMutesAtom = atom((get) => mutesOf(get(myServersAtom) ?? [], get(roomAtom)));
export const groupUnreadAtom = atom((get) => groupUnread(get(notificationsAtom) ?? [], get(groupMutesAtom)));
export const dmUnreadAtom = atom((get) => dmUnread(get(dmsAtom)));

function same(a: readonly string[] | undefined, b: readonly string[]): boolean {
  const was = a ?? [];
  return was.length === b.length && was.every((c, i) => c === b[i]);
}

store.sub(roomAtom, () => {
  const room = store.get(roomAtom);
  const mine = store.get(myServersAtom);
  const muted = room?.muted;
  if (!room || !muted || !mine?.some((s) => s.name === room.name && !same(s.muted, muted))) return;
  store.set(
    myServersAtom,
    mine.map((s) => (s.name === room.name ? { ...s, muted } : s))
  );
});
