import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { SHARE_HEAD, SHELL_TITLE, shareShell } from '../scripts/share-shell.ts';

test('the edge shell swaps the one title for the share head include', () => {
  const index = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const shell = shareShell(index);
  assert.ok(!shell.includes(SHELL_TITLE));
  assert.equal(shell.split(SHARE_HEAD).length, 2);
  assert.equal(shell.split('[[og').length, 2);
  assert.ok(shell.indexOf(SHARE_HEAD) < shell.indexOf('</head>'));
  assert.ok(shell.includes('<template id="watch-shell">'));
});

test('the edge shell refuses an index it cannot place the head in', () => {
  assert.throws(() => shareShell('<head></head>'));
  assert.throws(() => shareShell(`${SHELL_TITLE}${SHELL_TITLE}`));
  assert.throws(() => shareShell(`${SHELL_TITLE}[[og`));
});

test('the edge config uses the same delimiters and include', () => {
  const caddy = readFileSync(new URL('../Caddyfile.edge', import.meta.url), 'utf8');
  assert.ok(caddy.includes('between [[og ]]'));
  assert.ok(caddy.includes('/og-shell.html'));
  assert.ok(caddy.includes('handle /api/og/head/*'));
});
