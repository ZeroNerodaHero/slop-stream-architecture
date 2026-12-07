import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { checkNames, mayClaim, nameStateOf, typedName } from '../src/infra/name-check.ts';

const src = (file: string) => readFileSync(join(import.meta.dirname, '../src', file), 'utf8');

test('typing keeps only a name', () => {
  assert.equal(typedName('Few Efw!_'), 'fewefw_');
  assert.equal(typedName('x'.repeat(40)).length, 32);
});

test('the state follows the answer for the name in the box only', () => {
  assert.equal(nameStateOf('fewefw_', { name: 'fewefw_', free: true }, null), 'free');
  assert.equal(nameStateOf('billy', { name: 'billy', free: false }, null), 'taken');
  assert.equal(nameStateOf('fewefw', { name: 'fewefw_', free: true }, null), null);
  assert.equal(nameStateOf('', null, null), null);
  assert.equal(nameStateOf('nova', { name: 'nova', free: true }, 'nova'), 'taken');
});

test('claim waits for no answer but never goes on a taken name', () => {
  assert.equal(mayClaim('nova', null), true);
  assert.equal(mayClaim('nova', 'free'), true);
  assert.equal(mayClaim('nova', 'taken'), false);
  assert.equal(mayClaim('', null), false);
});

test('names are asked once typing pauses, and a late answer for an old name is dropped', async () => {
  const asked: string[] = [];
  const answers: string[] = [];
  const slow = new Map<string, () => void>();
  const c = checkNames(
    (n) => {
      asked.push(n);
      return new Promise((resolve) => slow.set(n, () => resolve(n !== 'billy')));
    },
    (a) => answers.push(`${a.name}:${a.free}`),
    20
  );
  c.typed('b');
  c.typed('bi');
  c.typed('billy');
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(asked, ['billy']);
  c.typed('nova');
  slow.get('billy')?.();
  await new Promise((r) => setTimeout(r, 40));
  slow.get('nova')?.();
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(asked, ['billy', 'nova']);
  assert.deepEqual(answers, ['nova:true']);
  c.typed('Bad Name');
  c.stop();
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(asked, ['billy', 'nova']);
});

test('the name step has no explainer copy and claims with one button', () => {
  const page = src('app/auth/OAuthPage.tsx');
  for (const gone of ['is new here', 'you are logged in as', 'up to 32', 'make the account', 'pick your name</']) assert.ok(!page.includes(gone), gone);
  assert.ok(page.includes('second account'));
  assert.ok(page.includes("'30 day cooldown on name changes'"));
  assert.ok(page.includes('one lowercase word'));
  assert.ok(page.includes('api.nameFree'));
});

test('the login dialog puts the providers first, filled with their brand', () => {
  const form = src('shared-components/AuthForm.tsx');
  assert.ok(form.includes('<OAuthButtons />'));
  assert.ok(form.indexOf('<OAuthButtons />') < form.indexOf('id="auth-name"'));
  const buttons = src('shared-components/OAuthButtons.tsx');
  assert.ok(buttons.includes('bg-[var(--brand)]'));
  assert.ok(buttons.includes('text-[var(--brand-on)]'));
});

test('turnstile only shows when it has to ask', () => {
  const t = src('shared-components/Turnstile.tsx');
  assert.ok(t.includes("appearance: 'interaction-only'"));
  assert.ok(!t.includes('min-h-[65px]'));
});

test('a sheet opened on a phone leaves nothing focused, so no tooltip shows', () => {
  const sheet = src('shared-components/MobileSheet.tsx');
  assert.ok(sheet.includes('if (at instanceof HTMLElement && dialog.contains(at)) at.blur();'));
});
