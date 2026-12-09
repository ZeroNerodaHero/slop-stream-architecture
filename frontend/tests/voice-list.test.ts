import assert from 'node:assert/strict';
import { test } from 'node:test';

import { foldVoiceList, isMine, seatOf, voiceList } from '../src/app/explore/voice-list.ts';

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
  const list = voiceList([m('al', 1)], 'me', [{ user: 'me' }, { user: 'al' }, { user: 'bo' }, { user: '' }]);
  assert.deepEqual(
    list.map((p) => [p.name, p.uid]),
    [
      ['me', ''],
      ['al', 'u-al'],
      ['bo', '']
    ]
  );
});

test('a seat under an old name is the row the api lists under the new one', () => {
  const list = voiceList(
    [m('bo', 1), { name: 'alice', uid: 'u-al', since: 2 }],
    'bo',
    [
      { user: 'bo', uid: 'u-bo' },
      { user: 'al', uid: 'u-al' },
      { user: 'cy', uid: 'u-cy' }
    ],
    'u-bo'
  );
  assert.deepEqual(
    list.map((p) => [p.name, p.uid]),
    [
      ['bo', 'u-bo'],
      ['alice', 'u-al'],
      ['cy', '']
    ]
  );
});

test('my own row is found by my id after my rename', () => {
  const list = voiceList([m('bo', 1), { name: 'al', uid: 'u-me', since: 2 }], 'alice', [{ user: 'alice', uid: 'u-me' }], 'u-me');
  assert.deepEqual(
    list.map((p) => p.name),
    ['al', 'bo']
  );
  assert.equal(isMine({ name: 'al', uid: 'u-me' }, 'alice', 'u-me'), true);
  assert.equal(isMine({ name: 'alice', uid: '' }, 'alice', null), true);
  assert.equal(isMine({ name: 'bo', uid: 'u-bo' }, 'alice', 'u-me'), false);
  assert.equal(isMine({ name: 'bo', uid: '' }, null, null), false);
});

test('a row finds its seat by uid first, by name after', () => {
  const seats = [{ user: 'al', uid: 'u-al' }, { user: 'bo', uid: 'u-bo' }, { user: 'cy' }];
  assert.equal(seatOf(seats, { name: 'alice', uid: 'u-al' })?.user, 'al');
  assert.equal(seatOf(seats, { name: 'bo', uid: '' })?.user, 'bo');
  assert.equal(seatOf(seats, { name: 'cy', uid: 'u-cy' })?.user, 'cy');
  assert.equal(seatOf(seats, { name: 'dee', uid: 'u-dee' }), undefined);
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
