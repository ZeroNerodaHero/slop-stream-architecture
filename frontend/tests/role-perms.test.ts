import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { drillIn, drillOut } from '../src/app/explore/role-drill.ts';

const room = readFileSync(join(import.meta.dirname, '../src/app/explore/ServerRoom.tsx'), 'utf8');
const roles = room.slice(room.indexOf('function RolesSection('), room.indexOf('const ROLE_ROW = '));
const tile = room.slice(room.indexOf('function PowerTile('), room.indexOf('const TILE_SPAN'));

test('opening a role keeps the panel scroll and jumps to the top, going back puts it back', () => {
  const panel = { scrollTop: 420 };
  const drill = drillIn(panel, 'role-row-mod');
  assert.equal(panel.scrollTop, 0);
  panel.scrollTop = 90;
  assert.equal(drillOut(panel, drill), 'role-row-mod');
  assert.equal(panel.scrollTop, 420);
});

test('going back without a drill or a panel leaves things alone', () => {
  const panel = { scrollTop: 30 };
  assert.equal(drillOut(panel, null), null);
  assert.equal(panel.scrollTop, 30);
  assert.equal(drillOut(null, drillIn(null, 'role-add')), 'role-add');
});

test('an open role or owner renders only its editor, never the list', () => {
  const owner = roles.slice(roles.indexOf('if (ownerDraft !== null) {'), roles.indexOf('if (open && openRole) {'));
  const role = roles.slice(roles.indexOf('if (open && openRole) {'), roles.lastIndexOf('<Section title="roles"'));
  for (const editor of [owner, role]) {
    assert.match(editor, /return \(\s*<>\s*\{slot\(/);
    assert.match(editor, /\{backButton\}/);
    assert.doesNotMatch(editor, /group-roles|<Section|<PowerIcons/);
  }
  assert.match(owner, /content="owner has every power"/);
  assert.match(owner, /<RiLockLine aria-hidden size=\{14\} \/>/);
  assert.match(role, /id="role-delete"/);
  assert.ok(role.indexOf('role-name') < role.indexOf('role-powers-label'));
  assert.ok(role.indexOf('role-powers-label') < role.indexOf('role-cooldown-label'));
  assert.ok(role.indexOf('role-cooldown-label') < role.indexOf("footer('role-cancel'"));
});

test('back, cancel, save and delete all return to the list and restore the scroll', () => {
  assert.match(roles, /<Tooltip content="back">[\s\S]*?aria-label="back" onClick=\{back\}[\s\S]*?<RiArrowLeftLine aria-hidden size=\{18\} \/>/);
  assert.match(roles, /<Button id=\{cancelId\} size="sm" onClick=\{back\}>/);
  assert.match(roles, /const from = drillOut\(/);
  assert.match(roles, /drill\('role-row-owner'\)/);
  assert.match(roles, /drill\(`role-row-\$\{role\.id\}`\)/);
  assert.match(room, /\[div:not\(:empty\)\+&\]:sr-only/);
});

test('the owner explainer and the tile subtext are gone', () => {
  assert.doesNotMatch(room, /an owner has every power and sees every channel/);
  assert.doesNotMatch(room, /\bshort: /);
  assert.doesNotMatch(tile, /power\.short|text-\[10\.5px\]/);
});

test('a power tile is 56px with an 18px icon over a 13px name and keeps its tips', () => {
  assert.match(tile, /'flex h-14 min-w-0 flex-col items-center justify-center gap-1 rounded-card border/);
  assert.match(tile, /on \? 'border-primaryBlue bg-primaryBlue\/10 text-primaryBlue' : 'border-primaryStroke text-textTertiary'/);
  assert.match(tile, /active:scale-\[0\.97\]/);
  assert.match(tile, /!mine && 'opacity-40'/);
  assert.match(tile, /size=\{18\}/);
  assert.match(tile, /text-\[13px\] font-semibold/);
  assert.match(tile, /`\$\{power\.label\}: not yours to give`/);
  assert.match(tile, /powerTip\(power\)/);
  assert.doesNotMatch(roles + tile, /shadow|\bring-|(?<!Section)\stitle=|z-\d|z-\[|^\s*\/\/|\{\/\*/m);
});
