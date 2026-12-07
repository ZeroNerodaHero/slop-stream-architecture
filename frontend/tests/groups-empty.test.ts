import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { createAs, privateOwned, shownSections } from '../src/app/explore/empty-states.ts';

const src = (file: string) => readFileSync(join(import.meta.dirname, '../src', file), 'utf8');

test('not searching shows your groups and discover even when empty', () => {
  assert.deepEqual(shownSections({ q: '', people: 0, yours: 0, discover: 0, live: 0 }), { people: false, yours: true, discover: true, live: false, miss: false });
});

test('a search that matches nothing shows one miss band and hides every section', () => {
  assert.deepEqual(shownSections({ q: 'gcp', people: 0, yours: 0, discover: 0, live: 0 }), { people: false, yours: false, discover: false, live: false, miss: true });
});

test('a partial miss hides only the empty sections', () => {
  assert.deepEqual(shownSections({ q: 'mi', people: 2, yours: 0, discover: 3, live: 0 }), { people: true, yours: false, discover: true, live: false, miss: false });
  assert.deepEqual(shownSections({ q: 'mi', people: 0, yours: 1, discover: 0, live: 0 }), { people: false, yours: true, discover: false, live: false, miss: false });
});

test('people still looking keeps the people section and holds off the miss band', () => {
  const shown = shownSections({ q: 'gcp', people: null, yours: 0, discover: 0, live: 0 });
  assert.equal(shown.people, true);
  assert.equal(shown.miss, false);
});

test('a live stream in a matching group is not a miss', () => {
  assert.equal(shownSections({ q: 'gcp', people: 0, yours: 0, discover: 0, live: 1 }).miss, false);
});

test('create buttons follow the group limit and guests log in', () => {
  assert.equal(createAs(undefined, true), null);
  assert.equal(createAs(null, false), 'login');
  assert.equal(createAs('billy', true), 'make');
  assert.equal(createAs('billy', false), null);
});

test('make one public points at an owned private group only', () => {
  assert.equal(privateOwned([{ name: 'a', owner: false, public: false }, { name: 'b', owner: true, public: true }]), null);
  assert.equal(privateOwned([{ name: 'b', owner: true, public: true }, { name: 'c', owner: true, public: false }]), 'c');
});

test('the old floating empty lines are gone', () => {
  const page = src('app/explore/ExplorePage.tsx');
  for (const line of ['nobody', 'nothing in yours matches', 'nothing public matches', 'no public groups to find', 'you are not in a group yet']) assert.ok(!page.includes(`'${line}'`) && !page.includes(`>${line}<`), line);
});
