import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const root = join(import.meta.dirname, '../src/shared-components');
const src = (file: string) => readFileSync(join(root, file), 'utf8');

test('the shared modal body centers and stretches inputs and lists', () => {
  const sheet = src('MobileSheet.tsx');
  assert.match(sheet, /export const MODAL_BODY =/);
  assert.match(sheet, /items-center justify-center/);
  assert.match(sheet, /:is\(input,textarea,ul,ol,form,fieldset,label,table\)\]:self-stretch/);
});

test('confirm and link dialogs use the shared modal body', () => {
  assert.match(src('ConfirmDialog.tsx'), /data-modal-body="" className=\{cn\('mt-5', MODAL_BODY\)\}/);
  assert.match(src('shield/LinkDialog.tsx'), /data-modal-body="" className=\{cn\('mt-5', MODAL_BODY\)\}/);
});

test('the face id hero is shared, not copied', () => {
  assert.match(src('shield/FaceIdHero.tsx'), /size-\[72px\]/);
  for (const f of ['shield/ShieldUnlockSheet.tsx', 'user-modal/SecurityTab.tsx']) {
    assert.match(src(f), /<FaceIdHero \/>/, f);
    assert.doesNotMatch(src(f), /const CORNERS/, f);
  }
});

test('link a phone body content is not pinned left', () => {
  const all = src('shield/LinkGiver.tsx');
  const giver = all.slice(all.indexOf('<LinkDialog'));
  assert.doesNotMatch(giver, /self-start/);
  assert.doesNotMatch(giver, /flex-wrap items-center justify-between/);
});

test('add passkey sits at the footer start of the last unlocked device modal', () => {
  const dialog = src('ConfirmDialog.tsx');
  assert.match(dialog, /footerStart\?: ReactNode/);
  assert.match(dialog, /footerStart && 'flex-wrap justify-between'/);
  const sec = src('user-modal/SecurityTab.tsx');
  const warn = sec.slice(sec.indexOf('function LogoutWarning'), sec.indexOf('function LoggedIn'));
  assert.match(warn, /footerStart=\{\s*words\.add && \(\s*<Button id="sec-add-passkey" size="sm" variant="outline"/);
  assert.equal(warn.match(/sec-add-passkey/g)?.length, 1);
});
