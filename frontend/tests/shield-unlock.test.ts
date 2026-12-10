import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { b64u, toHex } from '../src/infra/shield/codec.ts';
import { derive, publicOf, toWire, verifyBinding } from '../src/infra/shield/keys.ts';
import { unlockPlan } from '../src/infra/shield/unlock.ts';

const V = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'shield-unlock-vectors.json'), 'utf8'));
const DAY = 24 * 60 * 60 * 1000;
const CREATED = 1767225600000;

test('the unlock vector phrase derives the vector seed and kid', () => {
  const keys = derive(V.phrase, V.account);
  assert.equal(toHex(keys.seed), V.seed_hex);
  assert.equal(b64u.encode(keys.kid), V.kid_b64u);
});

test('words that match the server kid unlock locally with the stored created_ms', () => {
  const keys = derive(V.phrase, V.account);
  const kid = b64u.encode(keys.kid);
  for (const later of [DAY + 1, 3 * DAY, 400 * DAY]) {
    const plan = unlockPlan(kid, { kid, created_ms: CREATED }, CREATED + later);
    assert.deepEqual(plan, { put: false, createdMs: CREATED });
    assert.ok(verifyBinding(publicOf(keys, V.account, plan.createdMs)));
  }
});

test('words for a new key or no server key still put with a fresh created_ms', () => {
  const keys = derive(V.phrase, V.account);
  const kid = b64u.encode(keys.kid);
  const now = CREATED + 3 * DAY;
  assert.deepEqual(unlockPlan(kid, null, now), { put: true, createdMs: now });
  assert.deepEqual(unlockPlan(kid, undefined, now), { put: true, createdMs: now });
  assert.deepEqual(unlockPlan(kid, { kid: b64u.encode(new Uint8Array(16)), created_ms: CREATED }, now), { put: true, createdMs: now });
  const wire = toWire(publicOf(keys, V.account, unlockPlan(kid, null, now).createdMs));
  assert.equal(wire.created_ms, now);
  assert.equal(wire.kid, V.kid_b64u);
});
