export const MAX_OFFLINE_NOTE_CHARS = 140;

export type PictureChange = { kind: 'keep' } | { kind: 'set'; picture: Blob } | { kind: 'remove' };

export interface OfflineScreen {
  offline: number | null;
  note: string;
}

export interface OfflineApi {
  saveOffline: (name: string, picture: Blob, onProgress?: (sent: number) => void) => Promise<{ offline: number }>;
  deleteOffline: (name: string) => Promise<unknown>;
  saveOfflineNote: (name: string, note: string) => Promise<{ offline_note: string }>;
}

export interface OfflineSave {
  screen: OfflineScreen;
  error: string | null;
  pictureError?: string;
}

export interface PictureUrls {
  offlineUrl: (name: string, version: number) => string;
  streamThumbUrl: (name: string, id: number) => string;
}

export function offlinePictureUrl(urls: PictureUrls, name: string, offline: number | null, thumb: number | undefined): string | null {
  if (offline !== null) return urls.offlineUrl(name, offline);
  if (thumb !== undefined) return urls.streamThumbUrl(name, thumb);
  return null;
}

export function previewPictureUrl(
  urls: PictureUrls,
  name: string,
  offline: number | null,
  thumb: number | undefined,
  change: PictureChange,
  staged: string | null
): string | null {
  if (change.kind === 'set') return staged;
  return offlinePictureUrl(urls, name, change.kind === 'remove' ? null : offline, thumb);
}

export function canEditOffline(me: string | null, name: string, phase: string, expecting: boolean): boolean {
  return me !== null && name !== '' && me === name && phase === 'waiting' && !expecting;
}

export function offlineDirty(before: OfflineScreen, change: PictureChange, note: string): boolean {
  if (change.kind === 'set') return true;
  if (change.kind === 'remove' && before.offline !== null) return true;
  return note.trim() !== before.note;
}

export function pictureAfter(before: OfflineScreen, change: PictureChange): boolean {
  return change.kind === 'set' || (change.kind === 'keep' && before.offline !== null);
}

export async function saveOfflineScreen(
  api: OfflineApi,
  name: string,
  before: OfflineScreen,
  change: PictureChange,
  note: string,
  why: (err: unknown) => string,
  onProgress?: (sent: number) => void
): Promise<OfflineSave> {
  let offline = before.offline;
  try {
    if (change.kind === 'set') offline = (await api.saveOffline(name, change.picture, onProgress)).offline;
  } catch (err) {
    return { screen: before, error: null, pictureError: why(err) };
  }
  try {
    if (change.kind === 'remove' && offline !== null) {
      await api.deleteOffline(name);
      offline = null;
    }
  } catch (err) {
    return { screen: before, error: `not saved: ${why(err)}` };
  }
  const typed = note.trim();
  if (typed === before.note) return { screen: { offline, note: before.note }, error: null };
  try {
    const saved = await api.saveOfflineNote(name, typed);
    return { screen: { offline, note: saved.offline_note }, error: null };
  } catch (err) {
    return { screen: { offline, note: before.note }, error: `not saved: ${why(err)}` };
  }
}
