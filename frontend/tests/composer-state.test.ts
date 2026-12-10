import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import {
  clampWords,
  COUNT_FROM,
  countShown,
  DM_PROMPT_WORDS,
  dmShieldPrompt,
  fieldDisabled,
  FLASH_MS,
  flashLive,
  liveWordsOf,
  placeholderOf,
  READY,
  rightSlotOf,
  secondsLeft,
  type ComposerFlash,
  type ComposerState
} from '../src/infra/composer-state.ts';

const read = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8');

const run = () => undefined;
const prompt: ComposerState = { kind: 'prompt', icon: 'lock', words: 'set up private messages', action: { label: 'set up', run } };
const blocked: ComposerState = { kind: 'blocked', icon: 'unlock', words: "maya hasn't set up yet", action: { label: 'nudge', run } };
const error: ComposerFlash = { kind: 'error', words: 'not sent', at: 1000 };

test('clampWords keeps 8 words at most', () => {
  assert.equal(clampWords('too long'), 'too long');
  assert.equal(clampWords('  a   b c '), 'a b c');
  assert.equal(clampWords('not friends. a chat is with someone you follow who follows you back'), 'not friends. a chat is with someone you');
  assert.equal(clampWords('one two three', 2), 'one two');
});

test('a flash lives for 3 seconds', () => {
  assert.equal(FLASH_MS, 3000);
  assert.equal(flashLive(error, 1000 + FLASH_MS - 1), true);
  assert.equal(flashLive(error, 1000 + FLASH_MS), false);
  assert.equal(flashLive(null, 0), false);
});

test('the count shows under 50 left', () => {
  assert.equal(countShown(COUNT_FROM), false);
  assert.equal(countShown(COUNT_FROM - 1), true);
  assert.equal(countShown(-12), true);
  assert.equal(countShown(null), false);
});

test('blocked and busy disable the field, a prompt does not', () => {
  assert.equal(fieldDisabled(READY), false);
  assert.equal(fieldDisabled(prompt), false);
  assert.equal(fieldDisabled(blocked), true);
  assert.equal(fieldDisabled({ kind: 'busy', words: 'waiting for keys' }), true);
});

test('the placeholder is the state words or a confirmation', () => {
  assert.equal(placeholderOf(READY, null, 'message'), 'message');
  assert.equal(placeholderOf(prompt, null, 'message'), 'set up private messages');
  assert.equal(placeholderOf(READY, { kind: 'confirm', words: 'maya timed out 10m', at: 0 }, 'message'), 'maya timed out 10m');
});

test('the right slot: an error wins, a prompt only takes it while the draft is empty', () => {
  assert.equal(rightSlotOf(READY, null, true), 'send');
  assert.equal(rightSlotOf(prompt, null, true), 'action');
  assert.equal(rightSlotOf(prompt, null, false), 'send');
  assert.equal(rightSlotOf(blocked, null, false), 'action');
  assert.equal(rightSlotOf({ ...blocked, action: { label: 'nudge', run, busy: true } } as ComposerState, null, true), 'spinner');
  assert.equal(rightSlotOf({ kind: 'busy', words: 'waiting' }, null, true), 'spinner');
  assert.equal(rightSlotOf(prompt, error, true), 'error');
  assert.equal(rightSlotOf(READY, { kind: 'confirm', words: 'ok', at: 0 }, true), 'send');
});

test('the live words hold the state, the flash and the count', () => {
  assert.equal(liveWordsOf(READY, null, 1400), '');
  assert.equal(liveWordsOf(prompt, null, 1400), 'set up private messages');
  assert.equal(liveWordsOf(READY, { kind: 'error', words: 'too long', at: 0 }, -12), 'too long. 12 over');
  assert.equal(liveWordsOf(READY, null, 7), '7 left');
});

test('dm shield prompts: off and locked prompt, no peer key blocks, one-shots otherwise', () => {
  const base = { shown: true, on: true, peerKey: true };
  assert.deepEqual(dmShieldPrompt({ ...base, state: 'off' }), { kind: 'setup', blocked: false });
  assert.deepEqual(dmShieldPrompt({ ...base, state: 'locked' }), { kind: 'unlock', blocked: false });
  assert.deepEqual(dmShieldPrompt({ ...base, state: 'ready', peerKey: false }), { kind: 'nudge', blocked: true });
  assert.equal(dmShieldPrompt({ ...base, state: 'ready' }), null);
  assert.equal(dmShieldPrompt({ ...base, shown: false, state: 'off', oneShot: 'setup' }), null);
  assert.deepEqual(dmShieldPrompt({ ...base, on: false, state: 'off', oneShot: 'setup' }), { kind: 'setup', blocked: false });
  assert.deepEqual(dmShieldPrompt({ ...base, on: false, state: 'ready', peerKey: false, oneShot: 'nudge' }), { kind: 'nudge', blocked: false });
  assert.equal(dmShieldPrompt({ ...base, on: false, state: 'off' }), null);
});

test('dm prompt words are short', () => {
  assert.equal(DM_PROMPT_WORDS.setup.words('maya'), 'set up private messages');
  assert.equal(DM_PROMPT_WORDS.unlock.words('maya'), 'unlock to chat');
  assert.equal(DM_PROMPT_WORDS.nudge.words('maya'), "maya hasn't set up yet");
  for (const p of Object.values(DM_PROMPT_WORDS)) assert.ok(p.words('maya').split(' ').length <= 8 && p.action.split(' ').length <= 8);
});

test('secondsLeft never goes below zero', () => {
  assert.equal(secondsLeft(10_000, 0), 10);
  assert.equal(secondsLeft(10_001, 0), 11);
  assert.equal(secondsLeft(0, 5000), 0);
});

test('the dm composer has no row above or below it', () => {
  const dm = read('shared-components/FriendChat.tsx');
  assert.doesNotMatch(dm, /friend-chat-notice/);
  assert.match(dm, /<ComposerSlot\s+id="friend-chat"/);
  assert.match(dm, /countId="friend-chat-left"/);
  const toggle = read('shared-components/shield/ShieldToggle.tsx');
  assert.doesNotMatch(toggle, /friend-chat-shield-nudge|nudgeForAtom|showDmNotice/);
  const optin = read('shared-components/shield/ShieldOptinScreen.tsx');
  assert.doesNotMatch(optin, /shield-optin-hint|shield-optin-status|dmNoticeAtom/);
});

test('the composer slot owns one polite live node and no shadows', () => {
  const slot = read('shared-components/ComposerSlot.tsx');
  assert.equal(slot.match(/aria-live="polite"/g)?.length, 1);
  assert.match(slot, /className="sr-only" aria-live="polite"/);
  assert.match(slot, /<Tooltip open content=\{error\.words\}/);
  assert.doesNotMatch(slot, /shadow-|ring-|\btitle=|z-\[/);
});
