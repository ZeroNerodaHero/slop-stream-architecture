import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { GroupRoom } from '../src/infra/api.ts';
import type { GroupChange } from '../src/infra/frames.ts';
import { replaysOnLoad, replayVoice, voiceAvatar, withVoiceChange } from '../src/infra/voice-facts.ts';

const seat = (name: string, since: number, muted?: boolean) => ({ name, uid: `u-${name}`, since, muted });
const room = (voice: GroupRoom['voice'], channels = ['general', 'voice', 'stage']) =>
  ({ name: 'g', channels: channels.map((name) => ({ name })), voice }) as unknown as GroupRoom;
const came = (who: string, channel: string, muted = false): GroupChange => ({ what: 'voice', who, uid: `u-${who}`, channel, muted });
const left = (who: string, channel: string): GroupChange => ({ what: 'voice_left', who, uid: `u-${who}`, channel });
const mute = (who: string, muted: boolean): GroupChange => ({ what: 'voice_mute', who, uid: `u-${who}`, muted });
const names = (r: GroupRoom) => Object.fromEntries(Object.entries(r.voice ?? {}).map(([c, people]) => [c, people.map((p) => p.name)]));

test('a voice face is the voice row first, then the roster', () => {
  const member = (name: string, avatar: number | null) => ({ name, owner: false, roles: [], avatar });
  const got = {
    ...room({ voice: [{ ...seat('al', 1), avatar: 7 }, { ...seat('bo', 2), avatar: null }, seat('cy', 3)], stage: [{ ...seat('di', 4), avatar: 9 }] }),
    roster: [member('al', 5), member('bo', 6), member('ed', 8)]
  } as unknown as GroupRoom;
  assert.equal(voiceAvatar(got, 'al'), 7);
  assert.equal(voiceAvatar(got, 'di'), 9, 'someone outside the loaded roster page');
  assert.equal(voiceAvatar(got, 'bo'), 6, 'a row with no face falls back to the roster');
  assert.equal(voiceAvatar(got, 'ed'), 8, 'not in voice yet');
  assert.equal(voiceAvatar(got, 'cy'), null);
  assert.equal(voiceAvatar(room(undefined), 'al'), null);
});

test('a voice fact brings the face with it', () => {
  const fact: GroupChange = { what: 'voice', who: 'bo', uid: 'u-bo', channel: 'voice', avatar: 11 };
  const next = withVoiceChange(room({ voice: [seat('al', 1)] }), fact);
  assert.equal(next?.voice?.voice[1].avatar, 11);
  assert.equal(voiceAvatar(next as GroupRoom, 'bo'), 11);
});

test('a leave heard during the load is not undone by the answer', () => {
  const got = room({ voice: [seat('al', 1), seat('bo', 2)] });
  assert.deepEqual(names(replayVoice(got, [left('bo', 'voice')])), { voice: ['al'] });
});

test('a join heard during the load is added to the answer', () => {
  const got = room({ voice: [seat('al', 1)] });
  assert.deepEqual(names(replayVoice(got, [came('bo', 'voice')])), { voice: ['al', 'bo'] });
  assert.deepEqual(names(replayVoice(room(undefined), [came('bo', 'voice')])), { voice: ['bo'] });
});

test('a mute heard during the load marks the seat', () => {
  const got = room({ voice: [seat('al', 1), seat('bo', 2)] });
  const next = replayVoice(got, [mute('bo', true)]);
  assert.deepEqual(
    next.voice?.voice.map((p) => !!p.muted),
    [false, true]
  );
});

test('facts the answer already has change nothing', () => {
  const got = room({ voice: [seat('al', 1), seat('bo', 2, true)] });
  const next = replayVoice(got, [left('cy', 'voice'), came('al', 'voice'), came('bo', 'voice', true), mute('bo', true)]);
  assert.deepEqual(next.voice, got.voice);
});

test('facts replay in order, the last one about a person wins', () => {
  const got = room({ voice: [seat('al', 1)] });
  assert.deepEqual(names(replayVoice(got, [came('bo', 'voice'), left('bo', 'voice')])), { voice: ['al'] });
  assert.deepEqual(names(replayVoice(got, [left('al', 'voice'), came('al', 'stage')])), { stage: ['al'] });
  assert.deepEqual(names(replayVoice(got, [left('al', 'voice'), came('al', 'voice')])), { voice: ['al'] });
});

test('nothing heard returns the answer itself', () => {
  const got = room({ voice: [seat('al', 1)] });
  assert.equal(replayVoice(got, []), got);
});

test('a join for a channel renamed during the load lands under the name the answer has', () => {
  const renamed: GroupChange = { what: 'channel_renamed', channel: 'voice', name: 'lounge' };
  const after = room({ lounge: [seat('al', 1), seat('bo', 2)] }, ['general', 'lounge']);
  assert.deepEqual(names(replayVoice(after, [came('bo', 'voice'), renamed])), { lounge: ['al', 'bo'] });
  const before = room({ voice: [seat('al', 1)] });
  assert.deepEqual(names(replayVoice(before, [came('bo', 'voice'), renamed])), { voice: ['al', 'bo'] });
});

test('only voice facts and renames are kept for the replay', () => {
  assert.equal(replaysOnLoad(came('al', 'voice')), true);
  assert.equal(replaysOnLoad(left('al', 'voice')), true);
  assert.equal(replaysOnLoad(mute('al', true)), true);
  assert.equal(replaysOnLoad({ what: 'channel_renamed', channel: 'a', name: 'b' }), true);
  assert.equal(replaysOnLoad({ what: 'unchannel', channel: 'a' }), false);
  assert.equal(replaysOnLoad({ what: 'deleted' }), false);
});

test('a join for a channel this login does not have takes them off the list', () => {
  const got = room({ voice: [seat('al', 1), seat('bo', 2)] });
  assert.deepEqual(names(withVoiceChange(got, came('bo', 'hidden'))!), { voice: ['al'] });
});

test('a leave for someone not listed changes no list', () => {
  const got = room({ voice: [seat('al', 1)] });
  assert.deepEqual(withVoiceChange(got, left('cy', 'voice'))?.voice, got.voice);
  assert.equal(withVoiceChange(room(undefined), left('cy', 'voice')), null);
});
