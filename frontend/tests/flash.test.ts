import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createFlash, FLASH_FADE_MS, FLASH_HOLD_MS, type FlashPhase } from '../src/infra/flash.ts';

function watch(still = false) {
  const phases: FlashPhase[] = [];
  const flash = createFlash((p) => phases.push(p), () => still);
  return { phases, flash, last: () => phases.at(-1) };
}

test('a save shows, holds, fades, then hides', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { flash, phases, last } = watch();
  flash.show();
  assert.equal(last(), 'shown');
  t.mock.timers.tick(FLASH_HOLD_MS - 1);
  assert.equal(last(), 'shown');
  t.mock.timers.tick(1);
  assert.equal(last(), 'fading');
  t.mock.timers.tick(FLASH_FADE_MS);
  assert.deepEqual(phases, ['shown', 'fading', 'hidden']);
});

test('a new save resets the hold timer', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { flash, last } = watch();
  flash.show();
  t.mock.timers.tick(FLASH_HOLD_MS - 100);
  flash.show();
  t.mock.timers.tick(FLASH_HOLD_MS - 100);
  assert.equal(last(), 'shown');
  t.mock.timers.tick(100);
  assert.equal(last(), 'fading');
});

test('a new save during the fade brings it back to full', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { flash, last } = watch();
  flash.show();
  t.mock.timers.tick(FLASH_HOLD_MS + 100);
  assert.equal(last(), 'fading');
  flash.show();
  assert.equal(last(), 'shown');
  t.mock.timers.tick(FLASH_FADE_MS);
  assert.equal(last(), 'shown');
  t.mock.timers.tick(FLASH_HOLD_MS);
  assert.equal(last(), 'fading');
});

test('reduced motion skips the fade', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { flash, phases } = watch(true);
  flash.show();
  t.mock.timers.tick(FLASH_HOLD_MS);
  assert.deepEqual(phases, ['shown', 'hidden']);
});

test('stop cancels a pending hide', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { flash, phases } = watch();
  flash.show();
  flash.stop();
  t.mock.timers.tick(FLASH_HOLD_MS + FLASH_FADE_MS);
  assert.deepEqual(phases, ['shown']);
});
