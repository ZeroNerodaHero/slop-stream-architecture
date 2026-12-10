import { atom } from 'jotai';

import { favoritesFirst, favoritesInOrder } from '@/app/home/arrange';
import { api, type Explore, type Group, type NewGroup, type Server, messageOf } from '@/infra/api';
import { meAtom } from '@/infra/atoms/auth-atoms';
import { reconnectChat } from '@/infra/atoms/chat-atoms';
import { loadMyEmotes } from '@/infra/emotes';
import { roomAtom } from '@/infra/atoms/room-atoms';
import { queryClient } from '@/infra/query-client';
import { store } from '@/infra/store';

export const groupsAtom = atom<Group[]>([]);
export const groupsLoadedAtom = atom<boolean | undefined>(undefined);
export const groupsBusyAtom = atom(false);
export const groupsStatusAtom = atom('');
export const joinErrorAtom = atom('');
export const myGroupsAtom = atom((get) => get(groupsAtom).filter((g) => g.mine));
export const myBadgesAtom = atom((get) => {
  const mine = get(myGroupsAtom);
  const primary = mine.find((g) => g.primary);
  return primary ? [primary] : mine.slice(0, 1);
});
export const myServersAtom = atom<Server[] | undefined>(undefined);
export const publicServersAtom = atom<Server[] | undefined>(undefined);
export const groupIconsAtom = atom((get) => {
  const icons = new Map<string, number | null>();
  const heard = (name: string, icon: number | null | undefined) => {
    if (icon !== undefined) icons.set(name, icon);
  };
  for (const group of get(groupsAtom)) heard(group.name, group.icon);
  for (const server of get(publicServersAtom) ?? []) heard(server.name, server.icon);
  for (const server of get(myServersAtom) ?? []) heard(server.name, server.icon);
  const room = get(roomAtom);
  if (room) heard(room.name, room.icon);
  return icons;
});
export const groupColorsAtom = atom((get) => {
  const colors = new Map<string, string>();
  for (const group of get(groupsAtom)) colors.set(group.name, group.color);
  for (const server of get(publicServersAtom) ?? []) colors.set(server.name, server.color);
  for (const server of get(myServersAtom) ?? []) colors.set(server.name, server.color);
  const room = get(roomAtom);
  if (room?.color) colors.set(room.name, room.color);
  return colors;
});

export const groupInksAtom = atom((get) => {
  const inks = new Map<string, string | null>();
  const heard = (name: string, ink: string | null | undefined) => {
    if (ink !== undefined) inks.set(name, ink);
  };
  for (const group of get(groupsAtom)) heard(group.name, group.text_color);
  for (const server of get(publicServersAtom) ?? []) heard(server.name, server.text_color);
  for (const server of get(myServersAtom) ?? []) heard(server.name, server.text_color);
  const room = get(roomAtom);
  if (room) heard(room.name, room.text_color);
  return inks;
});

function recolor(name: string, color: string, textColor: string | null) {
  const paint = <T extends { name: string; color: string; text_color?: string | null }>(list: T[]): T[] =>
    list.some((g) => g.name === name && (g.color !== color || (g.text_color ?? null) !== textColor))
      ? list.map((g) => (g.name === name ? { ...g, color, text_color: textColor } : g))
      : list;
  store.set(groupsAtom, paint(store.get(groupsAtom)));
  const mine = store.get(myServersAtom);
  if (mine) store.set(myServersAtom, paint(mine));
  const others = store.get(publicServersAtom);
  if (others) store.set(publicServersAtom, paint(others));
  queryClient.setQueryData<Explore>(['explore'], (found) => found && { ...found, yours: paint(found.yours), discover: paint(found.discover) });
}

function retitle(name: string, title: string) {
  const rename = <T extends { name: string; title?: string | null }>(list: T[]): T[] =>
    list.some((g) => g.name === name && g.title !== title) ? list.map((g) => (g.name === name ? { ...g, title } : g)) : list;
  store.set(groupsAtom, rename(store.get(groupsAtom)));
  const mine = store.get(myServersAtom);
  if (mine) store.set(myServersAtom, rename(mine));
  const others = store.get(publicServersAtom);
  if (others) store.set(publicServersAtom, rename(others));
  queryClient.setQueryData<Explore>(['explore'], (found) => found && { ...found, yours: rename(found.yours), discover: rename(found.discover) });
}

let fetchedRank: ReadonlyMap<string, number> = new Map();

function markFavorite(name: string, favorite: boolean) {
  const mark = <T extends { name: string; favorite?: boolean }>(list: T[]): T[] => list.map((g) => (g.name === name ? { ...g, favorite } : g));
  store.set(groupsAtom, mark(store.get(groupsAtom)));
  const mine = store.get(myServersAtom);
  if (mine) store.set(myServersAtom, favoritesInOrder(mark(mine), fetchedRank));
  queryClient.setQueryData<Explore>(['explore'], (found) => found && { ...found, yours: mark(found.yours) });
  const room = store.get(roomAtom);
  if (room?.name === name) store.set(roomAtom, { ...room, favorite });
}

export async function setGroupFavorite(name: string, favorite: boolean): Promise<boolean> {
  markFavorite(name, favorite);
  try {
    await (favorite ? api.favoriteGroup(name) : api.unfavoriteGroup(name));
    return true;
  } catch {
    markFavorite(name, !favorite);
    return false;
  }
}

let roomColor: { name: string; color: string; ink: string | null } | null = null;
store.sub(roomAtom, () => {
  const room = store.get(roomAtom);
  const was = roomColor;
  roomColor = room ? { name: room.name, color: room.color, ink: room.text_color ?? null } : null;
  if (room && roomColor && was?.name === room.name && (was.color !== room.color || was.ink !== roomColor.ink) && room.color) recolor(room.name, room.color, roomColor.ink);
});

let roomTitle: { name: string; title: string | null } | null = null;
store.sub(roomAtom, () => {
  const room = store.get(roomAtom);
  const was = roomTitle;
  roomTitle = room ? { name: room.name, title: room.title ?? null } : null;
  if (room?.title && was?.name === room.name && was.title !== room.title) retitle(room.name, room.title);
});

let askingServers: Promise<void> | null = null;
let serversStamp = 0;
let serversAt = 0;
export const SERVERS_FRESH_MS = 10_000;

export async function loadGroups(): Promise<void> {
  try {
    store.set(groupsAtom, await api.groups());
    store.set(groupsLoadedAtom, true);
  } catch (err) {
    store.set(groupsLoadedAtom, false);
    store.set(groupsStatusAtom, `not loaded: ${messageOf(err)}`);
  }
}

export function loadServers(maxAgeMs = 0): Promise<void> {
  if (maxAgeMs > 0 && serversAt > 0 && Date.now() - serversAt < maxAgeMs) return Promise.resolve();
  if (!askingServers) {
    const stamp = serversStamp;
    askingServers = api
      .explore()
      .then((found) => {
        if (stamp !== serversStamp) return;
        serversAt = Date.now();
        fetchedRank = new Map(found.yours.map((server, at) => [server.name, at]));
        store.set(myServersAtom, favoritesFirst(found.yours));
        store.set(
          publicServersAtom,
          found.discover.filter((server) => server.public !== false)
        );
      })
      .catch(() => {
        if (stamp === serversStamp && store.get(myServersAtom) === undefined) store.set(myServersAtom, []);
      })
      .finally(() => {
        if (stamp === serversStamp) askingServers = null;
      });
  }
  return askingServers;
}

export function loadMyServers(): Promise<void> {
  if (!store.get(meAtom)) {
    store.set(myServersAtom, []);
    return Promise.resolve();
  }
  return loadServers();
}

export function forgetMyServers() {
  serversStamp += 1;
  askingServers = null;
  serversAt = 0;
  store.set(myServersAtom, undefined);
  store.set(publicServersAtom, undefined);
}

async function act(doing: string, call: () => Promise<unknown>, wearing: boolean): Promise<boolean> {
  store.set(groupsBusyAtom, true);
  store.set(groupsStatusAtom, '');
  try {
    await call();
    await loadGroups();
    void loadMyServers();
    if (wearing) {
      reconnectChat();
      void loadMyEmotes();
    }
    return true;
  } catch (err) {
    store.set(groupsStatusAtom, `not ${doing}: ${messageOf(err)}`);
    return false;
  } finally {
    store.set(groupsBusyAtom, false);
  }
}

export async function createGroup(group: NewGroup): Promise<Group | null> {
  let made = null as Group | null;
  const ok = await act(
    'made',
    async () => {
      made = await api.createGroup(group);
    },
    true
  );
  return ok ? made : null;
}

export function setGroupListed(name: string, isPublic: boolean): Promise<boolean> {
  return act(isPublic ? 'public' : 'private', () => api.setGroupPublic(name, isPublic), false);
}

export async function joinGroup(name: string): Promise<{ pending: boolean } | null> {
  store.set(joinErrorAtom, '');
  let pending = false;
  const ok = await act(
    'joined',
    async () => {
      pending = (await api.joinGroup(name))?.pending === true;
    },
    true
  );
  if (!ok) store.set(joinErrorAtom, store.get(groupsStatusAtom));
  return ok ? { pending } : null;
}

export function leaveGroup(name: string): Promise<boolean> {
  return act('left', () => api.leaveGroup(name), true);
}

export function setPrimaryGroup(name: string, on: boolean): Promise<boolean> {
  return act(
    on ? 'set' : 'cleared',
    () => (on ? api.setPrimaryGroup(name) : api.clearPrimaryGroup(name)),
    true
  );
}

export function deleteGroup(name: string, mine: boolean): Promise<boolean> {
  return act('deleted', () => api.deleteGroup(name), mine);
}

export function clearGroupsStatus() {
  store.set(groupsStatusAtom, '');
}
