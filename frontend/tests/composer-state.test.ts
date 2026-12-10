import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { chatBlockOf, FOLLOW_AGE_MS } from '../src/infra/chat-standing.ts';
import {
  CHAT_BLOCK_WORDS,
  chatBlockState,
  clampWords,
  COUNT_FROM,
  countShown,
  DM_PROMPT_WORDS,
  dmShieldPrompt,
  fieldDisabled,
  FLASH_MS,
  flashLive,
  GROUP_HOLD_WORDS,
  groupHoldState,
  liveWordsOf,
  placeholderOf,
  READY,
  rightSlotOf,
  sealHoldOf,
  secondsLeft,
  standingState,
  type ComposerFlash,
  type ComposerState,
  type GroupHold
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

test('group key holds map to blocked or busy, with set up and unlock actions', () => {
  const kinds: GroupHold[] = ['setup', 'unlock', 'unsupported', 'loading', 'awaiting', 'rotating', 'stuck', 'bad'];
  const calls: string[] = [];
  const acts = { setup: () => void calls.push('setup'), unlock: () => void calls.push('unlock') };
  const states = Object.fromEntries(kinds.map((k) => [k, groupHoldState(sealHoldOf(k)!, acts)])) as Record<GroupHold, ComposerState>;
  assert.equal(sealHoldOf(null), null);
  assert.deepEqual(sealHoldOf('awaiting'), { kind: 'awaiting', words: 'waiting for keys…' });
  const { setup, unlock } = states;
  assert.ok(setup.kind === 'blocked' && setup.icon === 'lock' && setup.words === 'set up private messages' && setup.action?.label === 'set up');
  assert.ok(unlock.kind === 'blocked' && unlock.icon === 'key' && unlock.words === 'unlock to chat' && unlock.action?.label === 'unlock');
  setup.action?.run();
  unlock.action?.run();
  assert.deepEqual(calls, ['setup', 'unlock']);
  assert.deepEqual(states.unsupported, { kind: 'blocked', icon: 'lock', words: 'private chat not available here' });
  assert.deepEqual(states.bad, { kind: 'blocked', icon: 'lock', words: 'group keys look wrong', tone: 'danger' });
  assert.deepEqual(states.loading, { kind: 'busy', words: 'loading keys…' });
  assert.deepEqual(states.awaiting, { kind: 'busy', words: 'waiting for keys…' });
  assert.deepEqual(states.rotating, { kind: 'busy', words: 'updating keys…' });
  assert.deepEqual(states.stuck, { kind: 'busy', words: 'waiting for a member to come online' });
  for (const k of kinds) {
    assert.ok(GROUP_HOLD_WORDS[k].split(' ').length <= 8);
    assert.ok(fieldDisabled(states[k]));
  }
  assert.equal(rightSlotOf(states.loading, null, true), 'spinner');
  assert.equal(rightSlotOf(states.bad, null, true), 'send');
});

test('chat mode blocks: log in, follow, and the follow-age countdown', () => {
  const login = () => undefined;
  const follow = { label: 'follow', run };
  assert.deepEqual(chatBlockState({ kind: 'accounts' }, { login, follow }), { kind: 'blocked', icon: 'login', words: 'log in to chat', action: { label: 'log in', run: login } });
  assert.deepEqual(chatBlockState({ kind: 'followers' }, { login, follow }), { kind: 'blocked', icon: 'follow', words: 'follow to chat', action: follow });
  assert.deepEqual(chatBlockState({ kind: 'followers' }, { login }), { kind: 'blocked', icon: 'follow', words: 'follow to chat' });
  assert.deepEqual(chatBlockState({ kind: 'age', until: null }, { login, follow }), { kind: 'blocked', icon: 'follow', words: 'follow for 1h to chat', action: follow });
  assert.deepEqual(chatBlockState({ kind: 'age', until: 5000 }, { login, follow }), { kind: 'blocked', icon: 'clock', words: 'follow for 1h to chat', until: 5000 });
  for (const words of Object.values(CHAT_BLOCK_WORDS)) assert.ok(words.split(' ').length <= 8);
});

test('chatBlockOf reads the mode, the account and the follow age', () => {
  const now = 10 * FOLLOW_AGE_MS;
  assert.equal(chatBlockOf('everyone', false, null, now), null);
  assert.deepEqual(chatBlockOf('accounts', false, null, now), { kind: 'accounts' });
  assert.equal(chatBlockOf('accounts', true, null, now), null);
  assert.deepEqual(chatBlockOf('followers', true, null, now), { kind: 'followers' });
  assert.equal(chatBlockOf('followers', true, 0, now), null);
  assert.deepEqual(chatBlockOf('followers_1h', true, null, now), { kind: 'age', until: null });
  assert.deepEqual(chatBlockOf('followers_1h', true, now - 60_000, now), { kind: 'age', until: now - 60_000 + FOLLOW_AGE_MS });
  assert.equal(chatBlockOf('followers_1h', true, now - FOLLOW_AGE_MS, now), null);
});

test('standing: a timeout counts down in the slot, a ban says so, the reason is the tip', () => {
  assert.deepEqual(standingState({ banned: false, until: 9000, reason: '' }), { kind: 'blocked', icon: 'clock', words: 'timed out', until: 9000 });
  assert.deepEqual(standingState({ banned: false, until: 9000, reason: 'calm down' }), { kind: 'blocked', icon: 'clock', words: 'timed out', until: 9000, tip: 'calm down' });
  assert.deepEqual(standingState({ banned: true, until: 0, reason: 'spam' }), { kind: 'blocked', icon: 'ban', words: "you're banned from this chat", tip: 'spam' });
  assert.equal(liveWordsOf(standingState({ banned: false, until: 9000, reason: '' }), null, null), 'timed out');
});

test('a confirm flash is the placeholder, not the ! in the send slot', () => {
  const confirm: ComposerFlash = { kind: 'confirm', words: 'maya timed out 10m', at: 0 };
  assert.equal(placeholderOf(READY, confirm, 'comment'), 'maya timed out 10m');
  assert.equal(rightSlotOf(READY, confirm, true), 'send');
  assert.equal(liveWordsOf(READY, confirm, null), 'maya timed out 10m');
});

test('the chat composer has no row above or below it', () => {
  const chat = read('shared-components/ChatPanel.tsx');
  assert.doesNotMatch(chat, /chat-seal-hold|chat-blocked|chat-notice|StandingBar|ChatNotice/);
  assert.match(chat, /countId="chat-left"/);
  assert.match(chat, /id: 'chat-standing',\s+'data-standing'/);
  const atoms = read('infra/atoms/chat-atoms.ts');
  assert.doesNotMatch(atoms, /showNotice\('log in to react'\)|showNotice\(hold\)/);
  assert.match(atoms, /showNotice\('chat is down, try again', NOTICE_MS, \(\) => this\.sendWhenOpen\(\)\)/);
  const mod = read('shared-components/ChatMod.tsx');
  assert.match(mod, /room\.confirm\(`\$\{line\.from\} timed out 10m`\)/);
  assert.match(mod, /room\.confirm\(`\$\{line\.from\} banned`\)/);
});
