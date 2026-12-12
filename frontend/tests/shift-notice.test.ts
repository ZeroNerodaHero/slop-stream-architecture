import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const root = join(import.meta.dirname, '../src/shared-components');
const src = (file: string) => readFileSync(join(root, file), 'utf8');

test('a quiet status opens a notice and reserves nothing inline', () => {
  const parts = src('user-modal/parts.tsx');
  const status = parts.slice(parts.indexOf('export function Status('), parts.indexOf('interface OptionCardProps'));
  assert.match(status, /className="sr-only"/);
  assert.match(status, /<TextNotice id=\{`\$\{id\}-dialog`\}/);
  assert.doesNotMatch(status, /'mt-1'/);
});

test('a confirm error opens a nested notice instead of a line', () => {
  const confirm = src('ConfirmDialog.tsx');
  assert.match(confirm, /<TextNotice id=\{`\$\{id\}-error-dialog`\}/);
  assert.doesNotMatch(confirm, /role="alert" className="mt-4/);
});

test('the notice is the closable single ok confirm shell', () => {
  const notice = src('NoticeDialog.tsx');
  assert.match(notice, /closable\s+alone/);
  assert.match(notice, /yes="ok"/);
});
