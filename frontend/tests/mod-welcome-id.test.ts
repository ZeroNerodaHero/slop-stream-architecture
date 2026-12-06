import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const modTab = readFileSync(join(import.meta.dirname, '../src/shared-components/ModTab.tsx'), 'utf8');

test('the welcome card and its textarea have different ids', () => {
  assert.match(modTab, /<Card id="mod-welcome-card" title="welcome message"/);
  assert.match(modTab, /<WelcomeEditor id="mod-welcome" /);
  const ids = [...modTab.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(ids.filter((id) => id === 'mod-welcome').length, 1);
});
