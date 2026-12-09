import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ACCOUNTS_ONLY, blockedWords, chatModeOf, FOLLOW_AGE, FOLLOWERS_ONLY, standingClock, standingLeft, standingOf, standingWords } from '../src/infra/chat-standing.ts';

test('a standing frame is banned, a timeout from now, or nothing', () => {
  assert.deepEqual(standingOf({ banned: true }, 1000), { banned: true, until: 0, reason: '' });
  assert.deepEqual(standingOf({ timeout_ms: 90_000, reason: 'calm down' }, 1000), { banned: false, until: 91_000, reason: 'calm down' });
  assert.equal(standingOf({ type: 'standing' }), null, 'an empty standing lifts it');
  assert.equal(standingOf({ timeout_ms: 0 }), null);
  assert.equal(standingOf(undefined), null);
  assert.equal(standingOf('banned'), null);
});

test('the composer counts a timeout down and says a ban plainly', () => {
  const timed = standingOf({ timeout_ms: 75_000, reason: 'spam' }, 0)!;
  assert.equal(standingWords(timed, 0), 'timed out · 1:15 left');
  assert.equal(standingWords(timed, 2_000), 'timed out · 1:13 left', 'it ticks down');
  assert.equal(standingLeft(timed, 80_000), 0, 'never below zero');
  assert.equal(standingWords({ banned: true, until: 0, reason: '' }, 0), "you're banned from this chat");
  assert.equal(standingClock(59), '0:59');
  assert.equal(standingClock(3600 + 62), '1:01:02', 'hours past an hour');
});

test('who is kept out by a chat mode, up front', () => {
  assert.equal(chatModeOf('accounts'), 'accounts');
  assert.equal(chatModeOf('followers'), 'followers');
  assert.equal(chatModeOf(undefined), 'everyone');
  assert.equal(chatModeOf('nonsense'), 'everyone');
  assert.equal(chatModeOf('followers_1h'), 'followers_1h');
  assert.equal(blockedWords('everyone', false, null), null);
  assert.equal(blockedWords('accounts', false, null), ACCOUNTS_ONLY);
  assert.equal(blockedWords('accounts', true, null), null);
  assert.equal(blockedWords('followers', false, 0), ACCOUNTS_ONLY);
  assert.equal(blockedWords('followers', true, null), FOLLOWERS_ONLY);
  assert.equal(blockedWords('followers', true, 0), null);
});

test('followers 1h+ waits out the first hour of a follow', () => {
  const now = 10 * 3_600_000;
  const ago = (mins: number) => now - mins * 60_000;
  assert.equal(blockedWords('followers_1h', false, ago(120), now), ACCOUNTS_ONLY, 'a guest logs in first');
  assert.equal(blockedWords('followers_1h', true, null, now), FOLLOW_AGE, 'not following');
  assert.equal(blockedWords('followers_1h', true, ago(0), now), `${FOLLOW_AGE} · 60m left`);
  assert.equal(blockedWords('followers_1h', true, ago(59), now), `${FOLLOW_AGE} · 1m left`);
  assert.equal(blockedWords('followers_1h', true, ago(59.5), now), `${FOLLOW_AGE} · 1m left`, 'rounds up');
  assert.equal(blockedWords('followers_1h', true, ago(60), now), null);
  assert.equal(blockedWords('followers_1h', true, ago(61), now), null);
});
