import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  callBarShown,
  callHere,
  callWaitWord,
  drawerPlace,
  failedHere,
  failTitle,
  failUnseen,
  micControlOf,
  micMetering,
  selfSpeaks,
  serverMutedIn,
  sheetShuts,
  signedAway,
  voiceAfterRename,
  watchingTiles
} from '../src/infra/voice-call.ts';
import { type SeatState, STATE_EVERY_MS, STATE_GAP_MS, stateToSend, stateWait, voiceFailWords } from '../src/infra/voice-mic.ts';

const words = (text: string) => text.split(/\s+/).filter(Boolean).length;
const at = (phase: 'idle' | 'joining' | 'connected' | 'failed') => ({ phase, server: 'cats', channel: 'voice' });
const mic = { muted: false, lost: false, deaf: false, serverMuted: false };

test('a failed call is not the in-call view', () => {
  assert.equal(callHere(at('joining'), 'cats', 'voice'), true);
  assert.equal(callHere(at('connected'), 'cats', 'voice'), true);
  assert.equal(callHere(at('failed'), 'cats', 'voice'), false);
  assert.equal(callHere(at('idle'), 'cats', 'voice'), false);
  assert.equal(callHere(at('connected'), 'cats', 'lounge'), false);
  assert.equal(callHere(at('connected'), 'dogs', 'voice'), false);
});

test('the join card says why only for a failed call of its channel', () => {
  assert.equal(failedHere(at('failed'), 'cats', 'voice'), true);
  assert.equal(failedHere(at('failed'), 'cats', 'lounge'), false);
  assert.equal(failedHere(at('failed'), 'dogs', 'voice'), false);
  assert.equal(failedHere(at('joining'), 'cats', 'voice'), false);
  assert.equal(failedHere(at('idle'), 'cats', 'voice'), false);
});

test('a call that is not through names its wait', () => {
  assert.equal(callWaitWord({ phase: 'joining', linked: false, retry: 0 }), 'connecting…');
  assert.equal(callWaitWord({ phase: 'joining', linked: false, retry: 2 }), 'retrying…');
  assert.equal(callWaitWord({ phase: 'connected', linked: false, retry: 0 }), 'connecting…');
  assert.equal(callWaitWord({ phase: 'connected', linked: true, retry: 0 }), null);
});

test('a linked call whose peer dropped says it is reconnecting', () => {
  assert.equal(callWaitWord({ phase: 'connected', linked: true, retry: 0 }, true), 'reconnecting…');
  assert.equal(callWaitWord({ phase: 'connected', linked: true, retry: 0 }, false), null);
  assert.equal(callWaitWord({ phase: 'connected', linked: false, retry: 0 }, true), 'connecting…');
  assert.equal(callWaitWord({ phase: 'joining', linked: false, retry: 1 }, true), 'retrying…');
  assert.ok(words(callWaitWord({ phase: 'connected', linked: true, retry: 0 }, true) ?? '') <= 8);
});

test("a phone's call bar hides only under its own voice view", () => {
  assert.equal(callBarShown(false, null, 'voice'), true);
  assert.equal(callBarShown(true, null, 'voice'), true);
  assert.equal(callBarShown(true, 'lounge', 'voice'), true);
  assert.equal(callBarShown(true, 'voice', 'voice'), false);
});

test('the keyboard shuts an open call sheet', () => {
  assert.equal(sheetShuts(true, true), true);
  assert.equal(sheetShuts(true, false), false);
  assert.equal(sheetShuts(false, true), false);
});

test('the drawer closes when the voice view changes under the same channel', () => {
  assert.notEqual(drawerPlace('home', 'voice'), drawerPlace('home', null));
  assert.notEqual(drawerPlace('home', 'voice'), drawerPlace('home', 'lounge'));
  assert.notEqual(drawerPlace('home', null), drawerPlace('news', null));
  assert.equal(drawerPlace('home', 'voice'), drawerPlace('home', 'voice'));
  assert.notEqual(drawerPlace('a', 'b'), drawerPlace('a\nb', null));
});

test('the mic meter runs only on a shown panel with an open mic', () => {
  const on = { shown: true, inCall: true, muted: false, deaf: false, serverMuted: false, lost: false, ptt: false, talking: false };
  assert.equal(micMetering(on), true);
  assert.equal(micMetering({ ...on, shown: false }), false);
  assert.equal(micMetering({ ...on, inCall: false }), false);
  assert.equal(micMetering({ ...on, muted: true }), false);
  assert.equal(micMetering({ ...on, deaf: true }), false);
  assert.equal(micMetering({ ...on, serverMuted: true }), false);
  assert.equal(micMetering({ ...on, lost: true }), false);
  assert.equal(micMetering({ ...on, ptt: true }), false);
  assert.equal(micMetering({ ...on, ptt: true, talking: true }), true);
});

test("the screen stays awake for someone else's picture", () => {
  assert.equal(watchingTiles([]), false);
  assert.equal(watchingTiles([{ stream: null, self: false }]), false);
  assert.equal(watchingTiles([{ stream: {}, self: true }]), false);
  assert.equal(
    watchingTiles([
      { stream: {}, self: true },
      { stream: {}, self: false }
    ]),
    true
  );
});

test('the voice view follows a rename of its channel', () => {
  assert.equal(voiceAfterRename('voice', { from: 'voice', to: 'lounge' }), 'lounge');
  assert.equal(voiceAfterRename('other', { from: 'voice', to: 'lounge' }), null);
  assert.equal(voiceAfterRename(null, { from: 'voice', to: 'lounge' }), null);
  assert.equal(voiceAfterRename('voice', null), null);
  assert.equal(voiceAfterRename('voice', { from: 'voice', to: 'voice' }), null);
});

test('a closed fail dialog stays closed with its call', () => {
  const failed = { phase: 'failed' as const, acked: false };
  assert.equal(failUnseen(failed), true);
  assert.equal(failUnseen({ ...failed, acked: true }), false);
  const closed = { ...failed, acked: true, channel: 'voice' };
  assert.equal(failUnseen({ ...closed, channel: 'lounge' }), false);
  assert.equal(failUnseen({ phase: 'joining', acked: false }), false);
  assert.equal(failUnseen({ phase: 'idle', acked: false }), false);
});

test('a call that had connected ends, one that had not failed to join', () => {
  assert.equal(failTitle(true), 'call ended');
  assert.equal(failTitle(false), 'failed to join');
});

test('a server mute is read from my voice rows', () => {
  const voice = { voice: [{ name: 'ann', muted: true }, { name: 'bob' }], lounge: [{ name: 'cy', muted: false }] };
  assert.equal(serverMutedIn(voice, 'ann'), true);
  assert.equal(serverMutedIn(voice, 'bob'), false);
  assert.equal(serverMutedIn(voice, 'cy'), false);
  assert.equal(serverMutedIn(voice, 'dee'), false);
  assert.equal(serverMutedIn(undefined, 'ann'), false);
  assert.equal(serverMutedIn(voice, ''), false);
});

test('a server mute follows my id when my row has another name', () => {
  const voice = {
    voice: [
      { name: 'al', uid: 'u1', muted: true },
      { name: 'alice', uid: 'u2' }
    ]
  };
  assert.equal(serverMutedIn(voice, 'alice', 'u1'), true);
  assert.equal(serverMutedIn(voice, 'al', 'u2'), false);
  assert.equal(serverMutedIn(voice, 'al', null), true);
});

test('a rename of my account keeps the call, another account ends it', () => {
  assert.equal(signedAway({ name: 'al', id: 'u1' }, { name: 'alice', id: 'u1' }), false);
  assert.equal(signedAway({ name: 'al', id: 'u1' }, { name: 'al', id: 'u1' }), false);
  assert.equal(signedAway({ name: 'al', id: 'u1' }, { name: null, id: 'u1' }), true);
  assert.equal(signedAway({ name: 'al', id: 'u1' }, { name: 'bo', id: 'u2' }), true);
  assert.equal(signedAway({ name: 'bo', id: 'u1' }, { name: 'bo', id: 'u2' }), true);
  assert.equal(signedAway({ name: 'al', id: null }, { name: 'alice', id: null }), true);
  assert.equal(signedAway({ name: 'al', id: null }, { name: 'al', id: 'u1' }), false);
  assert.equal(signedAway({ name: null, id: null }, { name: 'al', id: 'u1' }), false);
  assert.equal(signedAway({ name: undefined, id: null }, { name: 'al', id: null }), false);
});

test('the mic button is shut by a server mute and off while deaf', () => {
  assert.deepEqual(micControlOf(mic), { label: 'mute', off: false, disabled: false });
  assert.deepEqual(micControlOf({ ...mic, muted: true }), { label: 'unmute', off: true, disabled: false });
  assert.deepEqual(micControlOf({ ...mic, deaf: true }), { label: 'mute', off: true, disabled: false });
  assert.deepEqual(micControlOf({ ...mic, lost: true }), { label: 'mic lost', off: true, disabled: false });
  assert.deepEqual(micControlOf({ ...mic, serverMuted: true }), { label: 'server muted', off: true, disabled: true });
  assert.deepEqual(micControlOf({ ...mic, serverMuted: true, lost: true, deaf: true }), { label: 'server muted', off: true, disabled: true });
});

test('a server-muted mic never marks its owner speaking', () => {
  assert.equal(selfSpeaks(true, false), true);
  assert.equal(selfSpeaks(true, true), false);
  assert.equal(selfSpeaks(false, false), false);
});

test("the api's refusals have their own words", () => {
  assert.equal(voiceFailWords('room full'), 'this channel is full.');
  assert.equal(voiceFailWords('channel full'), 'this channel is full.');
  assert.equal(voiceFailWords('timed out'), 'you are timed out here.');
  assert.equal(voiceFailWords('already in voice'), 'you are in voice elsewhere.');
  assert.equal(voiceFailWords('disconnected'), 'a moderator disconnected you.');
  assert.equal(voiceFailWords('voice timed out: no answer'), 'something went wrong.');
  assert.equal(voiceFailWords('no audio path: nothing reached the voice server'), 'your network blocks voice. try another wifi');
  assert.equal(voiceFailWords('voice is unreachable: no answer'), "the voice server didn't answer.");
  for (const said of ['channel full', 'timed out', 'already in voice', 'disconnected']) assert.ok(words(voiceFailWords(said)) <= 8);
});

test('the frame budget has its own words', () => {
  assert.equal(voiceFailWords('too many frames'), 'too many changes at once. join again.');
  assert.ok(words(voiceFailWords('too many frames')) <= 8);
  assert.equal(voiceFailWords('too many voice peers from this address'), 'your network has too many in voice.');
});

test('a state equal to the last one sent is not sent again', () => {
  const on = { mute: true, deaf: false };
  assert.equal(stateToSend(null, null), null);
  assert.deepEqual(stateToSend(null, on), on);
  assert.equal(stateToSend(on, { mute: true, deaf: false }), null);
  assert.deepEqual(stateToSend(on, { mute: false, deaf: false }), { mute: false, deaf: false });
  assert.deepEqual(stateToSend(on, { mute: true, deaf: true }), { mute: true, deaf: true });
});

test('the first state goes at once and later ones wait', () => {
  assert.equal(stateWait(5000, null), 0);
  assert.equal(stateWait(5000, 5000), STATE_EVERY_MS);
  assert.equal(stateWait(5100, 5000), STATE_EVERY_MS - 100);
  assert.equal(stateWait(5000 + STATE_EVERY_MS, 5000), STATE_GAP_MS);
  assert.equal(stateWait(90_000, 5000), STATE_GAP_MS);
});

function sentBy(clicks: readonly number[]): number[] {
  const sends: number[] = [];
  let sent: SeatState | null = null;
  let latest: SeatState | null = null;
  let sentAt: number | null = null;
  let due: number | null = null;
  let mute = false;
  const fire = (now: number) => {
    due = null;
    const next = stateToSend(sent, latest);
    latest = null;
    if (!next) return;
    sent = next;
    sentAt = now;
    sends.push(now);
  };
  for (const now of clicks) {
    if (due !== null && due <= now) fire(due);
    mute = !mute;
    latest = { mute, deaf: false };
    const wait = stateWait(now, sentAt);
    if (wait <= 0) fire(now);
    else due = now + wait;
  }
  if (due !== null) fire(due);
  return sends;
}

const most = (sends: readonly number[], windowMs: number) => Math.max(0, ...sends.map((from) => sends.filter((at) => at >= from && at < from + windowMs).length));

test('held enter and fast clicks stay inside the frame budget', () => {
  const held = Array.from({ length: 600 }, (_, i) => 500 + i * 33);
  assert.ok(sentBy(held).length <= 2, 'a held key sends when it lets go');
  for (const gap of [50, 200, 260, 320, 400, 410, 700]) {
    const sends = sentBy(Array.from({ length: 400 }, (_, i) => i * gap));
    assert.ok(most(sends, 10_000) <= 25, `a click every ${gap}ms`);
    assert.ok(sends.every((at, i) => i === 0 || at - (sends[i - 1] ?? 0) >= STATE_EVERY_MS));
  }
  assert.deepEqual(sentBy([0]), [0]);
  assert.deepEqual(sentBy([0, 1000]), [0, 1000 + STATE_GAP_MS]);
  assert.deepEqual(sentBy([0, 1000, 1100]), [0], 'on then off again sends nothing');
});
