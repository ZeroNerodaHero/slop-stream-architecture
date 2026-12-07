import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import type { GroupRole, RolePerms } from '../src/infra/api.ts';
import { heldWith, memberRoles, type RoleViewer, settled } from '../src/infra/member-roles.ts';

const NO: RolePerms = { appearance: false, roles: false, channels: false, kick: false, ban: false, emotes: false };
const role = (id: string, perms: Partial<RolePerms> = {}): GroupRole => ({ id, name: id, color: '#ff0000', perms: { ...NO, ...perms } });
const ROLES = [role('admin', { roles: true, ban: true, kick: true }), role('mod', { roles: true, kick: true }), role('vip')];
const viewer = (over: Partial<RoleViewer> = {}): RoleViewer => ({ owner: false, perms: { ...NO, roles: true, kick: true }, roles: ROLES, ...over });
const held = (...ids: string[]) => ids.map((id) => ({ id, name: id, color: '#ff0000' }));

test('a manager can only hand out and take back roles inside their own powers', () => {
  const row = memberRoles(viewer(), held('admin', 'vip'), false);
  assert.deepEqual(
    row.chips.map((c) => [c.role.id, c.removable]),
    [
      ['admin', false],
      ['vip', true]
    ]
  );
  assert.deepEqual(
    row.offers.map((r) => r.id),
    ['mod']
  );
});

test('owners and site admins reach every role', () => {
  for (const over of [{ owner: true }, { admin: true }]) {
    const row = memberRoles(viewer(over), held('admin'), false);
    assert.equal(row.chips[0]?.removable, true);
    assert.deepEqual(
      row.offers.map((r) => r.id),
      ['mod', 'vip']
    );
  }
});

test('a viewer without the roles power sees chips only, and nothing when the member has no roles', () => {
  const ro = viewer({ perms: { ...NO, kick: true } });
  const row = memberRoles(ro, held('vip'), false);
  assert.deepEqual(
    row.chips.map((c) => c.removable),
    [false]
  );
  assert.equal(row.offers.length, 0);
  const none = memberRoles(ro, [], false);
  assert.equal(none.chips.length + none.offers.length, 0);
});

test('only an owner can touch an owner', () => {
  assert.equal(memberRoles(viewer(), held('vip'), true).offers.length, 0);
  assert.equal(memberRoles(viewer(), held('vip'), true).chips[0]?.removable, false);
  assert.equal(memberRoles(viewer({ owner: true }), held('vip'), true).chips[0]?.removable, true);
});

test('pending picks show right away and settle once the server agrees', () => {
  assert.deepEqual(
    heldWith(held('vip'), { mod: true, vip: false }, ROLES).map((r) => r.id),
    ['mod']
  );
  assert.deepEqual(heldWith(held('mod'), { mod: true }, ROLES).length, 1);
  assert.deepEqual(settled(held('mod'), { mod: true, vip: true }), { vip: true });
  assert.deepEqual(settled(held(), { vip: false }), {});
});

test('the popup shows a roles: label with chips and a single add button, never every role inline', () => {
  const src = readFileSync(join(import.meta.dirname, '../src/shared-components/GroupMod.tsx'), 'utf8');
  const box = src.slice(src.indexOf('id="member-info-roles"'), src.indexOf('id="member-info-actions"'));
  assert.match(box, />roles:</);
  assert.match(box, /row\.chips\.map/);
  assert.match(box, /<MenuButton/);
  assert.doesNotMatch(box, /room\?\.roles|<select|title=|shadow|ring-|z-\[/);
  assert.doesNotMatch(src, /^\s*(\/\/|\/\*)/m);
});
