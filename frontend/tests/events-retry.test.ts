import assert from 'node:assert/strict';
import { test } from 'node:test';

import { LINK_BACKOFF_MAX_MS, LINK_RETRY_MS, linkRetryDelay } from '../src/infra/frames.ts';
import { RESTART_SPREAD_MS } from '../src/infra/rt/wire.ts';

test('a 1001 restart comes back after a random 0 to 1.5s, open or not', () => {
  assert.equal(linkRetryDelay(1001, true, 0, () => 0), 0);
  assert.equal(linkRetryDelay(1001, true, 0, () => 0.5), 750);
  assert.equal(linkRetryDelay(1001, true, 0, () => 1), RESTART_SPREAD_MS);
  assert.equal(linkRetryDelay(1001, false, 5, () => 1), RESTART_SPREAD_MS);
});

test('any other close of an open socket waits 3s plus up to half again', () => {
  assert.equal(linkRetryDelay(1006, true, 0, () => 0), LINK_RETRY_MS);
  assert.equal(linkRetryDelay(1006, true, 0, () => 1), LINK_RETRY_MS * 1.5);
  assert.equal(linkRetryDelay(1000, true, 0, () => 0.5), Math.round(LINK_RETRY_MS * 1.25));
});

test('the jitter spreads a crowd: 1000 browsers do not come back in the same second', () => {
  let seed = 7;
  const random = () => {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
  };
  const restart = new Set<number>();
  const plain = new Set<number>();
  for (let i = 0; i < 1000; i++) {
    const r = linkRetryDelay(1001, true, 0, random);
    const p = linkRetryDelay(1006, true, 0, random);
    assert.ok(r >= 0 && r <= RESTART_SPREAD_MS);
    assert.ok(p >= LINK_RETRY_MS && p <= LINK_RETRY_MS * 1.5);
    restart.add(Math.floor(r / 100));
    plain.add(Math.floor(p / 100));
  }
  assert.ok(restart.size >= 15, 'restarts land across the whole 1.5s');
  assert.ok(plain.size >= 15, 'closes land across 3s to 4.5s');
});

test('a socket that never opened backs off from 3s, doubling, capped at a minute, with a quarter either way', () => {
  assert.equal(linkRetryDelay(1006, false, 1, () => 0.5), LINK_RETRY_MS);
  assert.equal(linkRetryDelay(1006, false, 2, () => 0.5), LINK_RETRY_MS * 2);
  assert.equal(linkRetryDelay(1006, false, 3, () => 0), Math.round(LINK_RETRY_MS * 4 * 0.75));
  assert.equal(linkRetryDelay(1006, false, 3, () => 1), Math.round(LINK_RETRY_MS * 4 * 1.25));
  assert.equal(linkRetryDelay(1006, false, 30, () => 0.5), LINK_BACKOFF_MAX_MS);
});
