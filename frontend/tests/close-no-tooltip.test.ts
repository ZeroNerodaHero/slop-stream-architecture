import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const root = join(import.meta.dirname, '../src');
const files = (readdirSync(root, { recursive: true }) as string[]).filter((f) => f.endsWith('.tsx'));
const src = (file: string) => readFileSync(join(root, file), 'utf8');

test('no modal close x has a close tooltip', () => {
  for (const f of files) assert.doesNotMatch(src(f), /<Tooltip[^>]*content=["'{`]+close["'}`]+/, f);
});

test('the modal close x buttons keep aria-label close and no title', () => {
  const ids = [
    ['shared-components/about/BlockModal.tsx', 'about-modal-close'],
    ['shared-components/about/AboutSettings.tsx', 'about-settings-close'],
    ['shared-components/about/AboutPreview.tsx', 'about-preview-close'],
    ['shared-components/shield/ShieldSetupModal.tsx', 'shield-setup-close'],
    ['shared-components/live/ModelDialog.tsx', 'model-dialog-close'],
    ['shared-components/live/ScreenPicker.tsx', 'screen-picker-close'],
    ['shared-components/Notifications.tsx', 'notifications-close'],
    ['shared-components/ProfilePopup.tsx', 'profile-popup-close']
  ];
  for (const [file, id] of ids) {
    const button = src(file).match(new RegExp(`<button[^>]*?id="${id}"[\\s\\S]*?>`))?.[0] ?? '';
    assert.match(button, /aria-label="close"/, id);
    assert.doesNotMatch(button, /\btitle=/, id);
  }
});
