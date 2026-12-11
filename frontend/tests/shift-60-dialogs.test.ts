import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const read = (p: string) => readFileSync(new URL(`../src/${p}`, import.meta.url), 'utf8');

test('auth form error opens a modal and the rules slot is always there', () => {
  const src = read('shared-components/AuthForm.tsx');
  assert.match(src, /<NoticeDialog id="auth-error"/);
  assert.doesNotMatch(src, /<p id="auth-error"/);
  assert.doesNotMatch(src, /\{checks && \(\s*<ul/);
  assert.match(src, /<ul id="auth-password-rules"[^>]*invisible/);
});

test('turnstile failure is a short modal', () => {
  const src = read('shared-components/Turnstile.tsx');
  assert.match(src, /<NoticeDialog id=\{`\$\{id\}-failed`\} title="human check did not load"/);
  assert.doesNotMatch(src, /let challenges\.cloudflare\.com through/);
  assert.doesNotMatch(src, /asking \|\| failed/);
});

test('desktop oauth waits in the or row and errors in a modal', () => {
  const src = read('shared-components/OAuthButtons.tsx');
  assert.match(src, /id="oauth-or" className="flex h-8 /);
  assert.match(src, /<NoticeDialog id="oauth-desktop-error"/);
  assert.doesNotMatch(src, /<p id="oauth-desktop-error"/);
});

test('admin and fleet errors open modals', () => {
  assert.match(read('app/admin/AdminPage.tsx'), /<NoticeDialog id="admin-janny-error"/);
  const fleet = read('app/fleet/FleetPage.tsx');
  assert.match(fleet, /<NoticeDialog id="fleet-login-error"/);
  assert.match(fleet, /<NoticeDialog id="fleet-action-error"/);
  assert.doesNotMatch(fleet, /<p className="px-3 py-2 text-decrease">\{error\}<\/p>/);
});
