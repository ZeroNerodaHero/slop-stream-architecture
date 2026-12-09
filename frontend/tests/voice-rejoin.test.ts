import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  type DropAsk,
  dropped,
  dropPlan,
  PARK_FOR_MS,
  rejoinHold,
  rejoinsAfterPark,
  rejoinWord,
  REJOIN_EVERY_MS,
  REJOIN_FOR_MS,
  REJOIN_GAP_MS,
  REJOIN_UNLINKED,
  RETRY_MS,
  SLEPT,
  sleptThrough,
  retryable,
  retryDelay,
  retryStep,
  type RetryAsk,
  VIDEO_FAILED,
  VIDEO_UNANSWERED,
  videoFailWord,
  voiceFailWords
} from '../src/infra/voice-mic.ts';

const UNREACHABLE = 'voice is unreachable: no answer';
const first = (ask: Partial<RetryAsk>) => retryStep({ error: UNREACHABLE, retry: 1, rejoin: false, online: true, since: 0, ...ask });
const again = (ask: Partial<RetryAsk>) => first({ rejoin: true, ...ask });

test('a join that never got udp is final on the first failure', () => {
  for (const error of ['no audio path: udp blocked', 'no audio path: nothing reached the voice server over udp 7883, a firewall is closing it']) {
    assert.equal(retryable(error), false);
    assert.deepEqual(first({ error }), { kind: 'fail' });
    assert.deepEqual(again({ error }), { kind: 'fail' });
    assert.equal(voiceFailWords(error), 'your network blocks voice. try another wifi');
  }
});

test('a first join keeps its four fast tries and then fails', () => {
  assert.deepEqual(
    [1, 2, 3, 4].map((retry) => first({ retry })),
    RETRY_MS.map((ms) => ({ kind: 'wait', ms }))
  );
  assert.deepEqual(first({ retry: 5 }), { kind: 'fail' });
  assert.equal(retryDelay(5), null);
});

test('a first join does not wait for the network', () => {
  assert.deepEqual(first({ online: false }), { kind: 'wait', ms: RETRY_MS[0] });
  assert.deepEqual(first({ online: false, retry: 5 }), { kind: 'fail' });
});

test('a dropped call spends no try while offline', () => {
  assert.deepEqual(again({ online: false }), { kind: 'park' });
  assert.deepEqual(again({ online: false, retry: 4, error: 'Failed to fetch' }), { kind: 'park' });
  assert.deepEqual(again({ online: false, retry: 9, since: REJOIN_FOR_MS * 10 }), { kind: 'park' });
});

test('a dropped call keeps trying at a flat pace past the fast tries', () => {
  assert.deepEqual(
    [1, 2, 3, 4].map((retry) => again({ retry })),
    RETRY_MS.map((ms) => ({ kind: 'wait', ms }))
  );
  assert.deepEqual(again({ retry: 5, since: 15_000 }), { kind: 'wait', ms: REJOIN_EVERY_MS });
  assert.deepEqual(again({ retry: 14, since: REJOIN_FOR_MS - 1 }), { kind: 'wait', ms: REJOIN_EVERY_MS });
  assert.deepEqual(again({ retry: 15, since: REJOIN_FOR_MS }), { kind: 'fail' });
});

test('a rejoin outlasts a slow voice server restart', () => {
  let since = 0;
  let retry = 0;
  for (;;) {
    const step = again({ retry: ++retry, since, error: retry % 2 ? UNREACHABLE : 'voice dropped before audio connected' });
    if (step.kind !== 'wait') break;
    since += step.ms;
  }
  assert.ok(since >= REJOIN_FOR_MS && since < REJOIN_FOR_MS + REJOIN_EVERY_MS);
  assert.ok(retry > RETRY_MS.length + 10);
});

test('a final word ends a rejoin at once, online or not', () => {
  for (const error of ['disconnected', 'replaced', 'room full', 'voice is not open']) {
    assert.deepEqual(again({ error }), { kind: 'fail' });
    assert.deepEqual(again({ error, online: false }), { kind: 'fail' });
  }
  assert.deepEqual(again({ error: 'not a member', status: 403, online: false }), { kind: 'fail' });
  assert.deepEqual(again({ error: 'bad gateway', status: 502, retry: 7, since: 30_000 }), { kind: 'wait', ms: REJOIN_EVERY_MS });
});

test('a video offer nobody answered is a dropped call', () => {
  assert.equal(videoFailWord(true), VIDEO_UNANSWERED);
  assert.equal(dropped(VIDEO_UNANSWERED), true);
  assert.equal(retryable(VIDEO_UNANSWERED), true);
  assert.equal(videoFailWord(false), VIDEO_FAILED);
  assert.equal(dropped(VIDEO_FAILED), false);
});

test('only a broken call counts as dropped', () => {
  assert.equal(dropped('voice dropped: connection broke'), true);
  assert.equal(dropped('voice dropped: server closed the call (1012)'), true);
  assert.equal(dropped('voice lost its connection'), true);
  assert.equal(dropped('disconnected'), false);
  assert.equal(dropped(UNREACHABLE), false);
  assert.equal(dropped('no audio path: udp blocked'), false);
});

test('a call parked offline for long does not rejoin by itself', () => {
  assert.equal(rejoinsAfterPark(30_000), true);
  assert.equal(rejoinsAfterPark(PARK_FOR_MS), true);
  assert.equal(rejoinsAfterPark(PARK_FOR_MS + 1), false);
});

const NOW = 1_800_000_000_000;
const BROKE = 'voice dropped: connection broke';
const NO_PATH = 'no audio path: udp blocked';
const drop = (ask: Partial<DropAsk>) =>
  dropPlan({ error: BROKE, retry: 0, linked: true, online: true, now: NOW, aliveAt: NOW - 150, rejoinedAt: 0, rejoinSince: null, ...ask });

test('a live call that drops joins again at once', () => {
  const plan = drop({});
  assert.deepEqual(plan, { step: { kind: 'wait', ms: RETRY_MS[0] }, again: true, word: BROKE, retry: 1, rejoinedAt: NOW, rejoinSince: NOW });
  assert.deepEqual(drop({ online: false }).step, { kind: 'park' });
  assert.deepEqual(drop({ error: 'disconnected' }), { step: { kind: 'fail' }, again: false, word: 'disconnected', retry: 1, rejoinedAt: 0, rejoinSince: null });
});

test('a device that slept through the park limit does not rejoin', () => {
  assert.equal(sleptThrough(0, NOW), false);
  assert.equal(sleptThrough(NOW - PARK_FOR_MS, NOW), false);
  assert.equal(sleptThrough(NOW - PARK_FOR_MS - 1, NOW), true);
  const aliveAt = NOW - 8 * 3_600_000;
  for (const error of [BROKE, 'voice lost its connection', SLEPT]) {
    for (const online of [true, false]) {
      const plan = drop({ error, online, aliveAt });
      assert.deepEqual(plan.step, { kind: 'fail' });
      assert.equal(plan.again, false);
      assert.equal(plan.rejoinSince, null);
    }
  }
  assert.deepEqual(drop({ linked: false, rejoinSince: aliveAt, error: 'voice dropped before audio connected', aliveAt }).step, { kind: 'fail' });
  assert.equal(drop({ aliveAt: NOW - 60_000 }).again, true);
  assert.equal(drop({ aliveAt: 0 }).again, true);
});

test('a second drop inside the gap waits it out instead of ending the call', () => {
  assert.equal(rejoinHold(NOW - 10_000, NOW), REJOIN_GAP_MS - 10_000);
  assert.equal(rejoinHold(NOW - REJOIN_GAP_MS, NOW), 0);
  assert.equal(rejoinHold(0, NOW), 0);
  assert.equal(rejoinHold(NOW + 5_000, NOW), REJOIN_GAP_MS);
  const plan = drop({ rejoinedAt: NOW - 10_000 });
  assert.equal(plan.again, true);
  assert.deepEqual(plan.step, { kind: 'wait', ms: REJOIN_GAP_MS - 10_000 });
  assert.equal(plan.rejoinedAt, NOW + REJOIN_GAP_MS - 10_000);
  assert.equal(plan.rejoinSince, NOW);
  assert.equal(plan.retry, 1);
  assert.deepEqual(drop({ rejoinedAt: NOW - REJOIN_GAP_MS + 500 }).step, { kind: 'wait', ms: RETRY_MS[0] });
  const offline = drop({ rejoinedAt: NOW - 10_000, online: false });
  assert.deepEqual(offline.step, { kind: 'park' });
  assert.equal(offline.rejoinedAt, NOW + REJOIN_GAP_MS - 10_000);
  const later = drop({ linked: false, retry: 1, rejoinedAt: plan.rejoinedAt, rejoinSince: NOW - 21_000, error: UNREACHABLE });
  assert.deepEqual(later.step, { kind: 'wait', ms: RETRY_MS[1] });
  assert.equal(later.rejoinedAt, plan.rejoinedAt);
});

test('an ice failure inside a rejoin run is a drop, not a blocked network', () => {
  assert.equal(rejoinWord(NO_PATH, true), REJOIN_UNLINKED);
  assert.equal(rejoinWord(NO_PATH, false), NO_PATH);
  assert.equal(rejoinWord(UNREACHABLE, true), UNREACHABLE);
  assert.equal(retryable(REJOIN_UNLINKED), true);
  const run = { linked: false, retry: 1, rejoinSince: NOW - 5_000 };
  for (const error of [NO_PATH, 'no audio path: nothing reached the voice server over udp 7883, a firewall is closing it']) {
    assert.deepEqual(drop({ ...run, error }), {
      step: { kind: 'wait', ms: RETRY_MS[1] },
      again: false,
      word: REJOIN_UNLINKED,
      retry: 2,
      rejoinedAt: 0,
      rejoinSince: NOW - 5_000
    });
    assert.deepEqual(drop({ ...run, error, online: false }).step, { kind: 'park' });
  }
  const spent = drop({ ...run, retry: 14, rejoinSince: NOW - REJOIN_FOR_MS, error: NO_PATH });
  assert.deepEqual(spent, { step: { kind: 'fail' }, again: false, word: NO_PATH, retry: 15, rejoinedAt: 0, rejoinSince: null });
  assert.deepEqual(drop({ linked: false, error: NO_PATH }).step, { kind: 'fail' });
  assert.equal(drop({ linked: false, error: NO_PATH }).word, NO_PATH);
});

test('a refused rejoin is final', () => {
  const plan = drop({ linked: false, retry: 0, rejoinSince: NOW - 1_000, error: 'replaced', status: 409 });
  assert.deepEqual(plan.step, { kind: 'fail' });
  assert.equal(voiceFailWords(plan.word), 'you joined voice somewhere else.');
});
