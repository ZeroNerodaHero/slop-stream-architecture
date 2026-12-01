import assert from 'node:assert/strict';
import { test } from 'node:test';

import { STATE_WORD, bytes, execUrl, pct, rate, seen } from '../src/app/fleet/fleet-api.ts';

test('numbers read short', () => {
  assert.equal(bytes(null), '—');
  assert.equal(bytes(512), '512 b');
  assert.equal(bytes(1536), '1.5 kb');
  assert.equal(bytes(3 * 1024 ** 3), '3.0 gb');
  assert.equal(rate(800), '800 b/s');
  assert.equal(rate(12_500), '12.5 kb/s');
  assert.equal(rate(4_200_000), '4.2 mb/s');
  assert.equal(pct(3.14159), '3.1%');
  assert.equal(pct(42.4), '42%');
  assert.equal(pct(undefined), '—');
});

test('last seen', () => {
  assert.equal(seen(null, 100), 'never');
  assert.equal(seen(95, 100), '5s ago');
  assert.equal(seen(100 - 125, 100), '2m ago');
  assert.equal(seen(100 - 7200, 100), '2h ago');
  assert.equal(seen(100 - 3 * 86400, 100), '3d ago');
});

test('the shell socket goes back to the page it came from', () => {
  const loc = { protocol: 'http:', host: '10.66.0.1:4400' } as Location;
  assert.equal(execUrl('ab c', loc), 'ws://10.66.0.1:4400/fleet/api/exec?ticket=ab%20c');
  assert.equal(execUrl('t', { protocol: 'https:', host: 'x' } as Location), 'wss://x/fleet/api/exec?ticket=t');
});

test('a machine switched off on purpose is not called down', () => {
  assert.equal(STATE_WORD['offline-expected'], 'off on purpose');
  assert.equal(STATE_WORD.unreachable, 'unreachable');
});
