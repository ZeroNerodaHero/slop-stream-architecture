import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const read = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8');
const friend = read('shared-components/FriendChat.tsx');
const emote = read('shared-components/Emote.tsx');

test('a dm mascot line is a normal row, not its own footer line', () => {
  assert.ok(!friend.includes('MascotLine'), 'no MascotLine');
  assert.ok(!friend.includes('text-[11px]'), 'no 11px footer');
  assert.ok(!/line\.kind === 'mascot'[^\n]*return </.test(friend), 'no early return for mascot lines');
  assert.ok(friend.includes('<MascotWords line={line} kind={mascot} me={me} />'), 'the mascot is the row body');
  assert.ok(friend.includes("const text = mascot ? '' : line.text;"), 'stored mascot words never show or copy');
  assert.ok(friend.includes('size="3.5em"'));
});

test('a jumbo emote sits at the top of the line', () => {
  assert.ok(emote.includes("const JUMBO = 'h-[3em] w-[3em] align-top';"));
});
