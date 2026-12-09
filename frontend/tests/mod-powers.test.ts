import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import type { GroupMember, GroupRoom, RolePerms } from '../src/infra/api.ts';
import { modPowers, NONE, readsLog } from '../src/infra/mod-powers.ts';

const NO: RolePerms = { appearance: false, roles: false, channels: false, kick: false, ban: false, emotes: false };
const ALL: RolePerms = { appearance: true, roles: true, channels: true, kick: true, ban: true, emotes: true };
const person = (name: string, owner = false): GroupMember => ({ name, owner, roles: [] });
const ROSTER = [person('al', true), person('bo', true), person('cy'), person('di')];
const room = (over: Partial<GroupRoom> & { perms?: RolePerms & { voice?: boolean } } = {}): GroupRoom =>
  ({ name: 'g', owner: false, perms: NO, roster: ROSTER, roles: [], ...over }) as GroupRoom;

test('nobody moderates themselves, and no room or no login is no power', () => {
  assert.deepEqual(modPowers(null, 'al', 'cy'), NONE);
  assert.deepEqual(modPowers(room({ owner: true, perms: ALL }), null, 'cy'), NONE);
  assert.deepEqual(modPowers(room({ owner: true, perms: ALL }), 'al', 'al'), NONE);
});

test('an owner may mute and disconnect a co-owner, as the api allows', () => {
  const can = modPowers(room({ owner: true, perms: ALL }), 'al', 'bo');
  assert.deepEqual(can, { kick: false, ban: false, voice: true, any: true });
});

test('someone who is not an owner has nothing on an owner', () => {
  assert.deepEqual(modPowers(room({ perms: { ...NO, kick: true, ban: true } }), 'cy', 'al'), NONE);
  assert.deepEqual(modPowers(room({ perms: { ...NO, voice: true } }), 'cy', 'bo'), NONE);
});

test('a member is moderated by what the powers say', () => {
  assert.deepEqual(modPowers(room({ owner: true, perms: ALL }), 'al', 'cy'), { kick: true, ban: true, voice: true, any: true });
  assert.deepEqual(modPowers(room({ perms: { ...NO, kick: true } }), 'cy', 'di'), { kick: true, ban: false, voice: true, any: true });
  assert.deepEqual(modPowers(room({ perms: { ...NO, ban: true } }), 'cy', 'di'), { kick: false, ban: true, voice: false, any: true });
  assert.deepEqual(modPowers(room({ perms: { ...NO, voice: true } }), 'cy', 'di'), { kick: false, ban: false, voice: true, any: true });
  assert.deepEqual(modPowers(room(), 'cy', 'di'), NONE);
});

test('the message log is for kick or ban, never the voice power alone', () => {
  assert.equal(readsLog(null), false);
  assert.equal(readsLog(room({ perms: { ...NO, voice: true } })), false);
  assert.equal(readsLog(room({ perms: { ...NO, kick: true } })), true);
  assert.equal(readsLog(room({ perms: { ...NO, ban: true } })), true);
});

test('member info asks for the log and draws its list only when it may be read', () => {
  const src = readFileSync(join(import.meta.dirname, '../src/shared-components/GroupMod.tsx'), 'utf8');
  assert.match(src, /const logs = readsLog\(room\);/);
  assert.match(src, /if \(!logs\) return;\s+setBusy\(true\);\s+void page\(null\);/);
  assert.match(src, /\{logs && \(\s+<ol id="member-info-lines"/);
});
