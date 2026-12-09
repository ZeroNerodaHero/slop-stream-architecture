import assert from 'node:assert/strict';
import { test } from 'node:test';

import { foldVoiceList, voiceList } from '../src/app/explore/voice-list.ts';

const m = (name: string, since: number) => ({ name, uid: `u-${name}`, since });

test('the current user is first, the rest keep the server order', () => {
  const list = voiceList([m('al', 1), m('bo', 2), m('cy', 3)], 'bo', null);
  assert.deepEqual(
    list.map((p) => p.name),
    ['bo', 'al', 'cy']
  );
});

test('nobody in the channel lists nobody', () => {
  assert.deepEqual(voiceList([], 'al', null), []);
});

test('an in-call viewer sees seats the api has not heard of yet', () => {
  const list = voiceList([m('al', 1)], 'me', ['me', 'al', 'bo', '']);
  assert.deepEqual(
    list.map((p) => [p.name, p.uid]),
    [
      ['me', ''],
      ['al', 'u-al'],
      ['bo', '']
    ]
  );
});

test('an outsider gets the api list as it is', () => {
  const people = [m('al', 1), m('bo', 2)];
  assert.deepEqual(voiceList(people, 'me', null), people);
});

test('six fit, seven fold to five and a +2', () => {
  const six = [1, 2, 3, 4, 5, 6];
  assert.deepEqual(foldVoiceList(six, false), { shown: six, hidden: 0 });
  const seven = [...six, 7];
  assert.deepEqual(foldVoiceList(seven, false), { shown: [1, 2, 3, 4, 5], hidden: 2 });
  assert.deepEqual(foldVoiceList(seven, true), { shown: seven, hidden: 0 });
});
