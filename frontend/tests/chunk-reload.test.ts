import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  CHUNK_RELOAD_KEY,
  CHUNK_RELOAD_QUIET_MS,
  claimChunkReload,
  claimReloadFor,
  isChunkLoadError,
  preloadFailure,
  sameOriginAssets
} from '../src/infra/chunk-reload.ts';

function memory(): { getItem(key: string): string | null; setItem(key: string, value: string): void; data: Map<string, string> } {
  const data = new Map<string, string>();
  return { data, getItem: (key) => data.get(key) ?? null, setItem: (key, value) => void data.set(key, value) };
}

test('every browser wording of a failed chunk import counts', () => {
  assert.equal(isChunkLoadError(new TypeError('Importing a module script failed.')), true);
  assert.equal(isChunkLoadError(new TypeError('Failed to fetch dynamically imported module: https://nodentity.xyz/assets/WatchPage-DRQL-CZ9.js')), true);
  assert.equal(isChunkLoadError(new TypeError('error loading dynamically imported module: https://nodentity.xyz/assets/WatchPage-DRQL-CZ9.js')), true);
  assert.equal(isChunkLoadError(new Error('Unable to preload CSS for https://nodentity.xyz/assets/index-CIZU-k5T.css')), true);
  assert.equal(isChunkLoadError('Importing a module script failed.'), true);
});

test('ordinary crashes do not reload', () => {
  assert.equal(isChunkLoadError(new TypeError("undefined is not an object (evaluating 'e.name')")), false);
  assert.equal(isChunkLoadError(new Error('404 Not Found')), false);
  assert.equal(isChunkLoadError(null), false);
  assert.equal(isChunkLoadError({ message: 'Importing a module script failed.' }), false);
});

test('one reload, then the crash page stays until the quiet time passes', () => {
  const store = memory();
  assert.equal(claimChunkReload(store, 1_000), true);
  assert.equal(store.data.get(CHUNK_RELOAD_KEY), '1000');
  assert.equal(claimChunkReload(store, 1_000 + CHUNK_RELOAD_QUIET_MS - 1), false);
  assert.equal(claimChunkReload(store, 1_000 + CHUNK_RELOAD_QUIET_MS), true);
});

test('a store that throws never reloads', () => {
  const broken = {
    getItem: () => {
      throw new Error('blocked');
    },
    setItem: () => undefined
  };
  assert.equal(claimChunkReload(broken, 5), false);
  const readOnly = {
    getItem: () => null,
    setItem: () => {
      throw new Error('quota');
    }
  };
  assert.equal(claimChunkReload(readOnly, 5), false);
});

test('only our own built assets get fetched again', () => {
  assert.deepEqual(
    sameOriginAssets(
      [
        'https://nodentity.xyz/assets/index-Dm1_yGcZ.js',
        'https://nodentity.xyz/assets/index-Dm1_yGcZ.js',
        '/assets/WatchPage-DRQL-CZ9.js',
        'https://challenges.cloudflare.com/turnstile/v0/api.js',
        'https://nodentity.xyz/api/me',
        'http://[bad'
      ],
      'https://nodentity.xyz'
    ),
    ['https://nodentity.xyz/assets/index-Dm1_yGcZ.js', 'https://nodentity.xyz/assets/WatchPage-DRQL-CZ9.js']
  );
});

test('a failed preload reloads once, and the same failure after that reload shows the crash page', () => {
  const store = memory();
  const event = Object.assign(new Event('vite:preloadError'), {
    payload: new TypeError('Failed to fetch dynamically imported module: https://nodentity.xyz/assets/AboutEditor-old.js')
  });
  assert.equal(claimReloadFor(preloadFailure(event), store, 10_000), true);
  assert.equal(claimReloadFor(preloadFailure(event), store, 10_000 + 2_000), false);
  assert.equal(claimReloadFor(preloadFailure(event), store, 10_000 + CHUNK_RELOAD_QUIET_MS), true);
});

test('an ordinary crash never spends the reload', () => {
  const store = memory();
  assert.equal(claimReloadFor(new TypeError("cannot read properties of undefined (reading 'x')"), store, 1_000), false);
  assert.equal(store.data.has(CHUNK_RELOAD_KEY), false);
  assert.equal(claimReloadFor(preloadFailure(new Event('vite:preloadError')), store, 1_000), false);
  assert.equal(claimReloadFor(new Error('Unable to preload CSS for /assets/index-old.css'), store, 1_000), true);
});
