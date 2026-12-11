import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const src = (file: string) => readFileSync(join(import.meta.dirname, '../src', file), 'utf8');

test('private messages settings confirm in a modal, never by swapping row buttons', () => {
  const settings = src('shared-components/shield/ShieldSettingsSection.tsx');
  assert.doesNotMatch(settings, />\s*sure\?/);
  for (const id of ['shield-reset', 'shield-off-confirm', 'shield-passkey-remove-']) assert.match(settings, new RegExp(`<ConfirmDialog\\s+id=\\{?[\`"]${id}`), id);
  assert.match(settings, /title="reset private messages"/);
  assert.match(settings, /message="old messages stay locked forever"/);
});

test('the closable confirm dialog close x keeps aria-label close and no tooltip', () => {
  const dialog = src('shared-components/ConfirmDialog.tsx');
  const button = dialog.match(/<button[^>]*?id=\{`\$\{id\}-close`\}[\s\S]*?>/)?.[0] ?? '';
  assert.match(button, /aria-label="close"/);
  assert.doesNotMatch(button, /\btitle=/);
  assert.doesNotMatch(dialog, /<Tooltip/);
});
