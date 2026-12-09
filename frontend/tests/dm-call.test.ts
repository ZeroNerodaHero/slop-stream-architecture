import assert from 'node:assert/strict';
import { test } from 'node:test';

import { briefPhase, callClock, callExit, callMarkOf, callStatus, inCallRoom, isDmRoom } from '../src/infra/dm-call.ts';

test('a call clock reads m:ss, and h:mm:ss past the hour', () => {
  assert.equal(callClock(0), '0:00');
  assert.equal(callClock(9), '0:09');
  assert.equal(callClock(83), '1:23');
  assert.equal(callClock(83.9), '1:23');
  assert.equal(callClock(3599), '59:59');
  assert.equal(callClock(3661), '1:01:01');
  assert.equal(callClock(-5), '0:00');
  assert.equal(callClock(Number.NaN), '0:00');
});

test('only a dm pair room is a dm room', () => {
  assert.ok(isDmRoom(`dm--${'0a'.repeat(14)}`));
  assert.ok(!isDmRoom('lounge'));
  assert.ok(!isDmRoom('dm--abc'));
  assert.ok(!isDmRoom(`dm--${'0a'.repeat(12)}-0042`));
  assert.ok(!isDmRoom(`dm--${'G'.repeat(28)}`));
});

test('what the call window says', () => {
  assert.equal(callStatus('calling', 'ann', null, 0), 'calling ann…');
  assert.equal(callStatus('declined', 'ann', null, 0), 'declined');
  assert.equal(callStatus('no answer', 'ann', 5, 9), 'no answer');
  assert.equal(callStatus('live', 'ann', null, 0), 'connecting…');
  assert.equal(callStatus('live', 'ann', 1000, 84_000), '1:23');
  assert.ok(briefPhase('declined') && briefPhase('no answer'));
  assert.ok(!briefPhase('calling') && !briefPhase('live'));
});

const ROOM = `dm--${'0a'.repeat(14)}`;
const live = { server: ROOM, phase: 'live' as const };
const failed = (error: string, server = ROOM) => ({ phase: 'failed' as const, server, error });

test('a call whose voice is still in the room is left alone', () => {
  assert.equal(callExit(live, { phase: 'joining', server: ROOM, error: '' }), null);
  assert.equal(callExit(live, { phase: 'connected', server: ROOM, error: '' }), null);
  assert.equal(callExit({ server: ROOM, phase: 'declined' }, failed('replaced')), null);
  assert.equal(callExit({ server: ROOM, phase: 'no answer' }, { phase: 'idle', server: '', error: '' }), null);
  assert.ok(inCallRoom(ROOM, { phase: 'joining', server: ROOM }));
  assert.ok(!inCallRoom(ROOM, { phase: 'connected', server: 'lounge' }));
  assert.ok(!inCallRoom(ROOM, { phase: 'failed', server: ROOM }));
});

test('a page that was replaced does not hang up for both', () => {
  for (const word of ['replaced', 'Replaced by a newer join']) {
    assert.deepEqual(callExit(live, failed(word)), { end: false, forget: true, notice: 'you joined voice somewhere else.', leave: true });
  }
  assert.equal(callExit({ server: ROOM, phase: 'calling' }, failed('replaced'))?.end, false);
});

test('a voice call that failed in the room says why and ends the call', () => {
  assert.deepEqual(callExit(live, failed('no microphone (NotAllowedError): allow it to talk')), {
    end: true,
    forget: true,
    notice: 'your browser blocked the mic.',
    leave: true
  });
  assert.deepEqual(callExit(live, failed('already in voice')), { end: true, forget: true, notice: 'you are in voice elsewhere.', leave: true });
  assert.equal(callExit(live, failed('no audio path'))?.notice, 'your network blocks voice. try another wifi');
  for (const said of [failed('replaced'), failed('already in voice'), failed('odd')]) {
    const words = callExit(live, said)?.notice ?? '';
    assert.ok(words.length > 0 && words.split(' ').length <= 8, words);
  }
});

test('a seat the api disconnected keeps the id for the late frame', () => {
  assert.deepEqual(callExit({ server: ROOM, phase: 'calling' }, failed('disconnected')), { end: true, forget: false, notice: null, leave: true });
});

test('a voice call that went elsewhere ends the call quietly', () => {
  const quiet = { end: true, forget: true, notice: null, leave: false };
  assert.deepEqual(callExit(live, { phase: 'idle', server: '', error: '' }), quiet);
  assert.deepEqual(callExit(live, { phase: 'joining', server: 'lounge', error: '' }), quiet);
  assert.deepEqual(callExit(live, failed('replaced', 'lounge')), quiet);
});

test('a dm line keeps its call mark only when it is one', () => {
  assert.deepEqual(callMarkOf({ outcome: 'ended', secs: 83 }), { outcome: 'ended', secs: 83 });
  assert.deepEqual(callMarkOf({ outcome: 'missed', secs: null }), { outcome: 'missed', secs: null });
  assert.deepEqual(callMarkOf({ outcome: 'declined' }), { outcome: 'declined', secs: null });
  assert.equal(callMarkOf({ outcome: 'odd' }), null);
  assert.equal(callMarkOf(null), null);
  assert.equal(callMarkOf('ended'), null);
});
