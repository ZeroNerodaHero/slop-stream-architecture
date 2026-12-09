import assert from 'node:assert/strict';
import { test } from 'node:test';

import { cameraMoved, cameraOpensAgain, type DropAsk, dropPlan, keepsScreen, PARK_FOR_MS, videoAsk, videoLabels } from '../src/infra/voice-mic.ts';

const NOW = 1_000_000;
const drop = (ask: Partial<DropAsk>) =>
  dropPlan({ error: 'voice dropped: connection broke', retry: 0, linked: true, online: true, now: NOW, aliveAt: NOW - 100, rejoinedAt: 0, rejoinSince: null, ...ask });

test('a drop that rejoins keeps the screen share, one that ends the call does not', () => {
  assert.equal(keepsScreen({ kind: 'wait', ms: 1000 }), true);
  assert.equal(keepsScreen({ kind: 'park' }), true);
  assert.equal(keepsScreen({ kind: 'fail' }), false);
  assert.equal(keepsScreen(drop({}).step), true);
  assert.equal(keepsScreen(drop({ online: false }).step), true);
  assert.equal(keepsScreen(drop({ error: 'voice dropped: no answer to a video offer' }).step), true);
  assert.equal(keepsScreen(drop({ linked: false, retry: 2, rejoinSince: NOW - 5_000, error: 'voice is unreachable: no answer' }).step), true);
  assert.equal(keepsScreen(drop({ error: 'bad offer' }).step), false);
  assert.equal(keepsScreen(drop({ error: 'replaced' }).step), false);
  assert.equal(keepsScreen(drop({ aliveAt: NOW - PARK_FOR_MS - 1 }).step), false);
});

test('a video line is labelled by its mid whatever its direction', () => {
  const sendonly = { mid: '18', direction: 'sendonly' };
  const inactive = { mid: '19', direction: 'inactive' };
  assert.deepEqual(videoLabels({ camera: sendonly, screen: null }), { '18': 'camera' });
  assert.deepEqual(videoLabels({ camera: inactive, screen: null }), { '19': 'camera' });
  assert.deepEqual(videoLabels({ camera: sendonly, screen: inactive }), { '18': 'camera', '19': 'screen' });
  assert.deepEqual(videoLabels({ camera: { mid: null }, screen: null }), {});
  assert.deepEqual(videoLabels({ camera: null, screen: null }), {});
});

test('an off asked while a picture is opening is held, not dropped', () => {
  assert.equal(videoAsk(true, false, true), 'hold');
  assert.equal(videoAsk(true, false, false), 'hold');
  assert.equal(videoAsk(true, true, true), 'keep');
  assert.equal(videoAsk(true, true, false), 'keep');
  assert.equal(videoAsk(false, false, true), 'off');
  assert.equal(videoAsk(false, true, false), 'on');
  assert.equal(videoAsk(false, true, true), 'none');
  assert.equal(videoAsk(false, false, false), 'none');
});

test('a camera that would not open is tried once more unless it was refused', () => {
  assert.equal(cameraOpensAgain({ name: 'NotReadableError' }), true);
  assert.equal(cameraOpensAgain({ name: 'AbortError' }), true);
  assert.equal(cameraOpensAgain(new Error('x')), true);
  assert.equal(cameraOpensAgain(null), true);
  assert.equal(cameraOpensAgain({ name: 'NotAllowedError' }), false);
});

test('a pick made while a camera was opening switches again', () => {
  assert.equal(cameraMoved('b', 'c'), true);
  assert.equal(cameraMoved('b', 'default'), true);
  assert.equal(cameraMoved('b', 'b'), false);
});
