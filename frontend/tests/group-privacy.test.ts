import assert from 'node:assert/strict';
import { test } from 'node:test';

import { NSFW_TIP, nsfwLock, privacyToggle } from '../src/app/explore/group-privacy.ts';

test('nsfw on shows private and locks the privacy toggle', () => {
  assert.deepEqual(privacyToggle({ public: true, adult: true }), { isPublic: false, disabled: true });
  assert.deepEqual(privacyToggle({ public: false, adult: true }), { isPublic: false, disabled: true });
});

test('nsfw off gives back the stored listed value', () => {
  assert.deepEqual(privacyToggle({ public: true, adult: false }), { isPublic: true, disabled: false });
  assert.deepEqual(privacyToggle({ public: false, adult: false }), { isPublic: false, disabled: false });
  assert.deepEqual(privacyToggle({ public: true }), { isPublic: true, disabled: false });
  assert.deepEqual(privacyToggle({}), { isPublic: true, disabled: false });
});

test('turning nsfw on and off again does not lose the stored value', () => {
  const room = { public: true, adult: false };
  const on = privacyToggle({ ...room, adult: true });
  assert.equal(on.isPublic, false);
  assert.equal(privacyToggle({ ...room, adult: false }).isPublic, true);
});

test('the nsfw switch says why when it cannot turn on', () => {
  assert.equal(nsfwLock({ adult: false, owner: true }), null);
  assert.equal(nsfwLock({ adult: true, owner: false }), null);
  assert.equal(nsfwLock({ adult: false, owner: false }), 'site admins can only turn adult content off');
  assert.equal(nsfwLock({ adult: false, owner: true, adult_locked: true }), 'a site admin turned adult content off here, so it stays off');
});

test('the tip text is exact', () => {
  assert.equal(NSFW_TIP, 'allow nsfw content in the server. nsfw content will make the server joinable by link and not publicly discoverable.');
});
