import { atom } from 'jotai';

import { NO_SLUGS, type SlugMap, type Slugged, keyIn, pathIn, slugIn, withSlugs } from '@/infra/group-slug-map';
import { store } from '@/infra/store';

export const groupSlugsAtom = atom<SlugMap>(NO_SLUGS);

export function learnSlugs(list: readonly Slugged[]): void {
  const was = store.get(groupSlugsAtom);
  const now = withSlugs(was, list);
  if (now !== was) store.set(groupSlugsAtom, now);
}

export function groupKey(slug: string): string {
  return keyIn(store.get(groupSlugsAtom), slug);
}

export function groupSlug(key: string): string {
  return slugIn(store.get(groupSlugsAtom), key);
}

export function groupPath(key: string, channel?: string | null): string {
  return pathIn(store.get(groupSlugsAtom), key, channel);
}
