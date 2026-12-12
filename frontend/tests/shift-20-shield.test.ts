import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const src = (file: string) => readFileSync(join(import.meta.dirname, '../src', file), 'utf8');

test('private messages settings put failures in a modal and keep rows still', () => {
  const settings = src('shared-components/shield/ShieldSettingsSection.tsx');
  assert.match(settings, /<Status id="shield-offer-status" text=\{words\} quiet \/>/);
  assert.doesNotMatch(settings, /!words && 'sr-only'/);
  assert.match(settings, /<Status id="shield-nudge-status" [^>]*quiet \/>/);
  assert.match(settings, /<Status id="shield-passkey-status" [^>]*quiet \/>/);
  assert.match(settings, /<TextNotice id="shield-status-dialog" text=\{error\} onClose=\{\(\) => store\.set\(shieldErrorAtom, ''\)\} \/>/);
  assert.doesNotMatch(settings, /support !== null && \(/);
  assert.match(settings, /disabled=\{busy \|\| support === null\}/);
  assert.match(settings, /passkeys === null && 'invisible'/);
});

test('link a phone opens a closable sheet instead of growing the row', () => {
  const giver = src('shared-components/shield/LinkGiver.tsx');
  assert.match(giver, /<LinkDialog id="shield-link-dialog"/);
  assert.doesNotMatch(giver, /id="shield-link" data-phase=\{phase\} className="[^"]*rounded-card/);
  const dialog = src('shared-components/shield/LinkDialog.tsx');
  assert.match(dialog, /SHEET_DIALOG/);
  assert.match(dialog, /\.showModal\(\)/);
  const close = dialog.match(/<button[^>]*?id=\{`\$\{id\}-close`\}[\s\S]*?>/)?.[0] ?? '';
  assert.match(close, /aria-label="close"/);
  assert.doesNotMatch(dialog, /\btitle=|<Tooltip|\bz-\[|zIndex/);
});

test('link receiver keeps its status and unlocking lines in reserved slots', () => {
  const receiver = src('shared-components/shield/LinkReceiver.tsx');
  assert.match(receiver, /<Status id="shield-receive-status" text=\{said\} \/>/);
  assert.match(receiver, /aria-invalid=\{!!said\}/);
  assert.match(receiver, /min-h-\[1\.5em\][^>]*>\s*\{phase === 'opening' \? 'unlocking…' : ''\}/);
});
