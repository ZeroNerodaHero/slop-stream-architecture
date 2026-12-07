import assert from 'node:assert/strict';
import { test } from 'node:test';

import { FACE_SIZE, faceShown } from '../src/infra/chat-face.ts';

test('face sizes: log 16px, bubbles 24px, blocks 32px', () => {
  assert.match(FACE_SIZE.log, /\bh-4 w-4\b/);
  assert.match(FACE_SIZE.bubbles, /\bh-6 w-6\b/);
  assert.match(FACE_SIZE.blocks, /\bh-8 w-8\b/);
});

test('log shows the face on every faced line, mine or not', () => {
  assert.equal(faceShown('log', true, true, false), true);
  assert.equal(faceShown('log', true, false, true), true);
  assert.equal(faceShown('log', false, true, false), false);
});

test('bubbles show the face only on the first of a run from someone else', () => {
  assert.equal(faceShown('bubbles', true, true, false), true);
  assert.equal(faceShown('bubbles', true, false, false), false);
  assert.equal(faceShown('bubbles', true, true, true), false);
  assert.equal(faceShown('bubbles', false, true, false), false);
});

test('blocks keep the face on the head line regardless of faced', () => {
  assert.equal(faceShown('blocks', false, true, false), true);
  assert.equal(faceShown('blocks', true, true, true), true);
  assert.equal(faceShown('blocks', true, false, false), false);
});
