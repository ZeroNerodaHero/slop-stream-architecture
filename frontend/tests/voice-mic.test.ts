import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  ctxStalled,
  isolationFailed,
  linesToWake,
  micLabel,
  micLostAfter,
  micLostAfterWake,
  micOpenOf,
  modeOffered,
  noMic,
  peerDropped,
  plainMic,
  retryable,
  seatMuted,
  voiceFailWords,
  voiceModeOf
} from '../src/infra/voice-mic.ts';

const named = (name: string) => ({ name });
const words = (text: string) => text.split(/\s+/).filter(Boolean).length;
const open = { muted: false, deaf: false, lost: false, ptt: false, held: false };

test('a mic that cannot reopen is lost only when its raw track is dead', () => {
  assert.equal(micLostAfter(false, 'ended'), true);
  assert.equal(micLostAfter(false, 'live'), false);
  assert.equal(micLostAfter(false, undefined), false);
  assert.equal(micLostAfter(true, 'ended'), false);
  assert.equal(micLostAfter(true, 'live'), false);
});

test('a lost mic is closed and the room hears muted', () => {
  assert.equal(micOpenOf(open), true);
  assert.equal(micOpenOf({ ...open, lost: true }), false);
  assert.equal(micOpenOf({ ...open, lost: true, ptt: true, held: true }), false);
  assert.equal(seatMuted(false, true), true);
  assert.equal(seatMuted(true, false), true);
  assert.equal(seatMuted(false, false), false);
});

test('mute, deafen and push to talk still decide an open mic', () => {
  assert.equal(micOpenOf({ ...open, muted: true }), false);
  assert.equal(micOpenOf({ ...open, deaf: true }), false);
  assert.equal(micOpenOf({ ...open, ptt: true }), false);
  assert.equal(micOpenOf({ ...open, ptt: true, held: true }), true);
});

test('push to talk is neither offered nor kept where there are no keys', () => {
  assert.equal(voiceModeOf('ptt', false), 'ptt');
  assert.equal(voiceModeOf('ptt', true), 'activity');
  assert.equal(voiceModeOf('activity', false), 'activity');
  assert.equal(voiceModeOf(7, false), 'activity');
  assert.equal(modeOffered('ptt', true), false);
  assert.equal(modeOffered('ptt', false), true);
  assert.equal(modeOffered('activity', true), true);
  assert.equal(micOpenOf({ ...open, ptt: voiceModeOf('ptt', true) === 'ptt' }), true);
});

test('paused lines are played again in a connected, visible call', () => {
  const a = { paused: true };
  const b = { paused: false };
  assert.deepEqual(linesToWake('connected', true, [a, b]), [a]);
  assert.deepEqual(linesToWake('connected', false, [a, b]), []);
  assert.deepEqual(linesToWake('joining', true, [a, b]), []);
  assert.deepEqual(linesToWake('failed', true, [a]), []);
});

test('only a disconnected peer is dropped', () => {
  assert.equal(peerDropped('disconnected'), true);
  assert.equal(peerDropped('connected'), false);
  assert.equal(peerDropped('failed'), false);
  assert.equal(peerDropped('new'), false);
});

test('the mic button names a lost mic', () => {
  assert.equal(micLabel(false, true), 'mic lost');
  assert.equal(micLabel(true, true), 'mic lost');
  assert.equal(micLabel(true, false), 'unmute');
  assert.equal(micLabel(false, false), 'mute');
});

test('isolation that did not attach falls back to the browser suppression', () => {
  assert.equal(isolationFailed(true, false), true);
  assert.equal(isolationFailed(true, true), false);
  assert.equal(isolationFailed(false, false), false);
  const asked = { echoCancellation: false, autoGainControl: true, noiseSuppression: false };
  assert.deepEqual(plainMic(asked), { echoCancellation: false, autoGainControl: true, noiseSuppression: true });
  assert.equal(asked.noiseSuppression, false);
});

test('no mic and a busy mic have their own words', () => {
  assert.equal(voiceFailWords(noMic(named('NotFoundError'))), 'no microphone found.');
  assert.equal(voiceFailWords(noMic(named('NotReadableError'))), 'another app is using your mic.');
  assert.equal(voiceFailWords(noMic(named('NotAllowedError'))), 'your browser blocked the mic.');
  assert.equal(voiceFailWords('server error'), 'something went wrong.');
  for (const name of ['NotFoundError', 'NotReadableError', 'NotAllowedError', 'AbortError']) {
    assert.ok(words(voiceFailWords(noMic(named(name)))) <= 8);
  }
});

test('only a blocked mic is told to allow it', () => {
  assert.ok(!noMic(named('NotFoundError')).includes('allow it'));
  assert.ok(!noMic(named('NotReadableError')).includes('allow it'));
  assert.ok(noMic(named('NotAllowedError')).includes('allow it to talk'));
  assert.ok(noMic(null).includes('(Error)'));
});

test('a mic that cannot open is not tried again', () => {
  assert.equal(retryable(noMic(named('NotReadableError'))), false);
  assert.equal(retryable(noMic(named('NotFoundError'))), false);
  assert.equal(retryable(noMic(named('NotAllowedError'))), false);
});

test('a moderator disconnect is final, a restart is not', () => {
  assert.equal(retryable('disconnected'), false);
  assert.equal(retryable('voice is unreachable: no answer'), true);
  assert.equal(retryable('voice is unreachable (1001)'), true);
  assert.equal(retryable('voice dropped before audio connected'), true);
  assert.equal(retryable('voice dropped: connection broke'), true);
  assert.equal(retryable('voice dropped: server closed the call (1012)'), true);
  assert.equal(retryable('voice lost its connection'), true);
  assert.equal(retryable('bad grant'), true);
  assert.equal(retryable('api unreachable'), true);
  assert.equal(retryable('room full'), false);
  assert.equal(retryable('anything', 403), false);
  assert.equal(retryable('anything', 502), true);
});

test('an audio context that left running is resumed, a closed one is not', () => {
  assert.equal(ctxStalled('running'), false);
  assert.equal(ctxStalled('suspended'), true);
  assert.equal(ctxStalled('interrupted'), true);
  assert.equal(ctxStalled('closed'), false);
  assert.equal(ctxStalled(undefined), false);
});

test('a mic whose context will not resume is lost, and one that does is back', () => {
  assert.equal(micLostAfterWake(false, false, 'live'), true);
  assert.equal(micLostAfterWake(true, false, 'live'), true);
  assert.equal(micLostAfterWake(true, true, 'live'), false);
  assert.equal(micLostAfterWake(false, true, 'live'), false);
  assert.equal(micLostAfterWake(true, true, 'ended'), true);
  assert.equal(micLostAfterWake(false, true, 'ended'), false);
  assert.equal(micLostAfterWake(true, true, undefined), true);
  assert.equal(micOpenOf({ ...open, lost: micLostAfterWake(false, false, 'live') }), false);
  assert.equal(micLabel(false, micLostAfterWake(false, false, 'live')), 'mic lost');
});

test('a seat taken by another tab or device is final and says so', () => {
  assert.equal(retryable('replaced'), false);
  assert.equal(voiceFailWords('replaced'), 'you joined voice somewhere else.');
});
