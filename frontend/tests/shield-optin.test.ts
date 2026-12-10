import assert from 'node:assert/strict';
import { test } from 'node:test';

import { noticeWords, OPTIN_ON_WORDS, OPTIN_SUBTEXT, optinMode, pendingFromFrame } from '../src/infra/shield/dm-logic.ts';

const off = { on: false, by: null, at: null };

test('with the flag off, or a thread the server did not mark opt-in, the toggle stays the legacy one', () => {
  assert.equal(optinMode(false, { ...off, optin: true, pending: { by: 'bob' } }, 'alice'), 'legacy');
  assert.equal(optinMode(true, off, 'alice'), 'legacy', 'no optin from the server means the old toggle');
  assert.equal(optinMode(false, { on: true, by: 'bob', at: 1 }, 'alice'), 'legacy');
  assert.equal(optinMode(true, undefined, 'alice'), 'none');
  assert.equal(optinMode(false, undefined, 'alice'), 'none');
});

test('with opt-in on, the mode follows the thread: request, waiting, accept, on', () => {
  assert.equal(optinMode(true, { ...off, optin: true, pending: null }, 'alice'), 'request');
  assert.equal(optinMode(true, { ...off, optin: true }, 'alice'), 'request');
  assert.equal(optinMode(true, { ...off, optin: true, pending: { by: 'alice' } }, 'alice'), 'pending-mine');
  assert.equal(optinMode(true, { ...off, optin: true, pending: { by: 'bob' } }, 'alice'), 'pending-theirs');
  assert.equal(optinMode(true, { on: true, by: 'bob', at: 1, optin: true, pending: { by: 'bob' } }, 'alice'), 'on', 'on wins over a stale ask');
  assert.equal(optinMode(true, { on: true, by: 'bob', at: 1, optin: true, pending: null }, 'alice'), 'on');
});

test('a dm_shield_req frame gives the pending ask or clears it', () => {
  assert.deepEqual(pendingFromFrame({ from: 'alice', to: 'bob', by: 'alice', at: 5, state: 'pending' }), { by: 'alice', at: 5 });
  assert.equal(pendingFromFrame({ from: 'bob', to: 'alice', by: null, at: null, state: 'none' }), null);
  assert.equal(pendingFromFrame({ from: 'bob', to: 'alice', by: null, at: null, state: 'on' }), null);
  assert.equal(pendingFromFrame({ from: 'alice', to: 'bob', by: null, at: 5, state: 'pending' }), null, 'a pending frame with no asker is ignored');
});

test('the shield on line reads as encrypted from here only with opt-in on', () => {
  assert.equal(noticeWords('shield_on', 'bob', 'alice', true), OPTIN_ON_WORDS);
  assert.equal(noticeWords('shield_on', 'alice', 'alice', true), OPTIN_ON_WORDS);
  assert.ok(OPTIN_ON_WORDS.split(/\s+/).filter((w) => w !== '·').length <= 8);
  assert.equal(noticeWords('shield_on', 'bob', 'alice'), 'bob turned on private messages');
  assert.equal(noticeWords('shield_on', 'bob', 'alice', false), 'bob turned on private messages');
  assert.equal(noticeWords('shield_on', 'alice', 'alice', false), 'you turned on private messages');
  assert.equal(noticeWords('shield_off', 'bob', 'alice', true), 'bob turned off private messages', 'off reads as before');
  assert.equal(noticeWords('shield_nudge', 'bob', 'alice', true), 'bob wants to chat privately');
});

test("the screen's subtext is Billy's words, verbatim", () => {
  assert.equal(OPTIN_SUBTEXT, 'by turning this on, you are encrypting this conversation. you need to authenticate on other devices to read this conversation');
});
