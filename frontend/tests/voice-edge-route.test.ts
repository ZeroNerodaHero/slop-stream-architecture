import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const root = path.join(import.meta.dirname, '..', '..');

test('every call the voice server makes to the api skips the forwarded-for header on the edge', () => {
  const api = fs.readFileSync(path.join(root, 'api/src/voice.rs'), 'utf8');
  const internal = [...api.matchAll(/\.route\("(\/api\/voice\/[a-z]+)"/g)].map((m) => m[1]).toSorted();
  assert.ok(internal.length >= 4, `found ${internal.join(' ')}`);
  const caddy = fs.readFileSync(path.join(root, 'frontend/Caddyfile.edge'), 'utf8');
  const matcher = /@voice_api \{\s*path ([^\n]+)/.exec(caddy);
  assert.ok(matcher, 'the edge caddy has a @voice_api matcher');
  const passed = matcher[1].trim().split(/\s+/).toSorted();
  assert.deepEqual(passed, internal);
});
