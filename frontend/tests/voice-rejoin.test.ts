import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  dropped,
  PARK_FOR_MS,
  rejoinsAfterPark,
  REJOIN_EVERY_MS,
  REJOIN_FOR_MS,
  RETRY_MS,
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
