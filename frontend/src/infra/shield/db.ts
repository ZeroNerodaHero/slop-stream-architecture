const DB = 'shield';
const VERSION = 1;
export const STORES = ['self', 'peers', 'groupKeys', 'cache', 'seen', 'media'] as const;
type Store = (typeof STORES)[number];

let opened: Promise<IDBDatabase> | null = null;

function open(): Promise<IDBDatabase> {
  opened ??= new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('no indexeddb here'));
      return;
    }
    const request = indexedDB.open(DB, VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      for (const name of STORES) if (!db.objectStoreNames.contains(name)) db.createObjectStore(name);
    };
    request.onsuccess = () => {
      request.result.onversionchange = () => {
        request.result.close();
        opened = null;
      };
      resolve(request.result);
    };
    request.onerror = () => reject(request.error ?? new Error('indexeddb failed'));
  }).catch((err: unknown) => {
    opened = null;
    throw err;
  });
  return opened;
}

const run = async <T>(store: Store, mode: IDBTransactionMode, act: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> => {
  const db = await open();
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction(store, mode);
    const request = act(tx.objectStore(store));
    tx.oncomplete = () => resolve(request.result);
    tx.onerror = () => reject(tx.error ?? new Error('indexeddb failed'));
    tx.onabort = () => reject(tx.error ?? new Error('indexeddb aborted'));
  });
};

export const get = <T>(store: Store, key: IDBValidKey) => run<T | undefined>(store, 'readonly', (s) => s.get(key) as IDBRequest<T | undefined>);
export const put = (store: Store, key: IDBValidKey, value: unknown) => run(store, 'readwrite', (s) => s.put(value, key));
export const del = (store: Store, key: IDBValidKey) => run(store, 'readwrite', (s) => s.delete(key));
export const within = <T>(store: Store, lo: string, hi: string) => run<T[]>(store, 'readonly', (s) => s.getAll(IDBKeyRange.bound(lo, hi)) as IDBRequest<T[]>);

export const wipe = async (): Promise<void> => {
  try {
    if (typeof indexedDB === 'undefined') return;
    if (!opened && typeof indexedDB.databases === 'function') {
      const known = await indexedDB.databases();
      if (!known.some((d) => d.name === DB)) return;
    }
    const db = await open();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([...STORES], 'readwrite');
      for (const name of STORES) tx.objectStore(name).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('indexeddb failed'));
    });
  } catch {
  }
};
