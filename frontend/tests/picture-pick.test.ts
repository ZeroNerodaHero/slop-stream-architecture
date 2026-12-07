import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const src = (file: string) => readFileSync(join(import.meta.dirname, '../src', file), 'utf8');
const pick = src('shared-components/PicturePick.tsx');

test('the picture pick has no tooltip or title and keeps its aria-label', () => {
  assert.doesNotMatch(pick, /Tooltip|\btitle=/);
  assert.match(pick, /aria-label=\{label\}/);
});

test('the picture pick scrim takes the shape of what it covers and clips to it', () => {
  assert.match(pick, /avatar: 'rounded-avatar'/);
  assert.match(pick, /card: 'rounded-card'/);
  assert.match(pick, /panel: 'rounded-panel'/);
  assert.match(pick, /'group\/pick absolute inset-0 cursor-pointer overflow-hidden', round/);
  assert.match(pick, /shape: PickShape;/);
  assert.doesNotMatch(pick, /shadow|\bring-|^\s*\/\/|\{\/\*|^\s*\/\*/m);
});

test('every picture pick says the shape of the picture under it', () => {
  const sites = [src('shared-components/MakeGroupDialog.tsx'), src('app/explore/ServerRoom.tsx')].join('\n');
  const uses = sites.match(/<PicturePick[\s\S]*?\/>/g) ?? [];
  assert.equal(uses.length, 6);
  for (const use of uses) assert.match(use, /shape="(avatar|card|panel)"/);
  for (const use of uses.filter((u) => /-icon-pick/.test(u))) assert.match(use, /shape="avatar"/);
});

test('the other picture controls drop their tooltips and keep their names', () => {
  const tab = src('shared-components/user-modal/ProfileTab.tsx');
  const avatar = tab.slice(tab.indexOf('{canEdit ? ('), tab.indexOf('{picking &&'));
  assert.doesNotMatch(avatar, /Tooltip|\btitle=/);
  assert.match(avatar, /aria-label="change picture"/);
  assert.match(avatar, /absolute inset-0 overflow-hidden rounded-avatar/);
  const attach = src('shared-components/AttachMenu.tsx');
  const plus = attach.slice(attach.indexOf('  return (\n'), attach.indexOf('{shown &&'));
  assert.match(plus, /aria-label="attach"/);
  assert.doesNotMatch(plus, /Tooltip|\btitle=/);
  assert.match(src('shared-components/MenuButton.tsx'), /content=\{note \?\? \(open \|\| !tip \? null : label\)\}/);
});
