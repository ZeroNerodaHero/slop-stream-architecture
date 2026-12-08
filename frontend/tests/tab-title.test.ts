import assert from 'node:assert/strict';
import { test } from 'node:test';

import { TitleStack, groupTabTitle } from '../src/infra/tab-title.ts';

test('a group tab reads #channel / group by default', () => {
  assert.equal(groupTabTitle(null, 't4t', 'general', false), '#general / t4t');
  assert.equal(groupTabTitle('', 't4t', 'general', false), '#general / t4t');
  assert.equal(groupTabTitle('   ', 't4t', 'general', false), '#general / t4t');
});

test('a voice channel drops the #', () => {
  assert.equal(groupTabTitle(null, 't4t', 'hangout', true), 'hangout / t4t');
  assert.equal(groupTabTitle('{group} · #{channel}', 't4t', 'hangout', true), 't4t · hangout');
});

test('a custom template fills its tokens', () => {
  assert.equal(groupTabTitle('{group}', 't4t', 'general', false), 't4t');
  assert.equal(groupTabTitle('{group} › {channel} › {channel}', 't4t', 'art', false), 't4t › art › art');
  assert.equal(groupTabTitle('the lounge', 't4t', 'art', false), 'the lounge');
});

test('the last holder with a title wins and the old title comes back', () => {
  const doc = { title: 'nodentity' };
  const stack = new TitleStack(doc);
  const page = stack.hold();
  stack.set(page, '#general / t4t');
  assert.equal(doc.title, '#general / t4t');
  const dm = stack.hold();
  assert.equal(doc.title, '#general / t4t');
  stack.set(dm, '@bob');
  assert.equal(doc.title, '@bob');
  stack.set(page, '#art / t4t');
  assert.equal(doc.title, '@bob');
  stack.set(dm, null);
  assert.equal(doc.title, '#art / t4t');
  stack.drop(dm);
  stack.drop(page);
  assert.equal(doc.title, 'nodentity');
});

test('a title someone else set is left alone', () => {
  const doc = { title: 'nodentity' };
  const stack = new TitleStack(doc);
  const dm = stack.hold();
  doc.title = 'kai · nodentity';
  stack.set(dm, '@bob');
  assert.equal(doc.title, '@bob');
  stack.set(dm, null);
  assert.equal(doc.title, 'kai · nodentity');
  stack.set(dm, '@bob');
  doc.title = 'nodentity';
  stack.drop(dm);
  assert.equal(doc.title, 'nodentity');
});
