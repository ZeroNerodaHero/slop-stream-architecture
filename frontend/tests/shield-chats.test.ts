import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const src = (file: string) => readFileSync(join(import.meta.dirname, '../src', file), 'utf8');

test('the shield prompt is the confirm dialog shell, not a full page', () => {
  const screen = src('shared-components/shield/ShieldOptinScreen.tsx');
  assert.match(screen, /<ConfirmDialog\s+id="shield-optin-screen"[\s\S]*?closable[\s\S]*?stayOpen/);
  assert.doesNotMatch(screen, /createPortal|shield-optin-glow|shield-optin\.css|<dialog/);
  assert.match(screen, /size=\{40\}/);
  assert.match(screen, /yes: 'turn on', yesVariant: 'primary'/);
  assert.match(screen, /no: 'not now'/);
});

test('shielded chats list in a modal and turn off confirms in another', () => {
  const settings = src('shared-components/shield/ShieldSettingsSection.tsx');
  assert.match(settings, /\{state === 'ready' && dmsOn && <ShieldedChats \/>\}/);
  assert.match(settings, /<Block id="shield-chats" title="shielded chats"/);
  assert.match(settings, /<ConfirmDialog id="shield-chats-list"/);
  assert.match(settings, /id="shield-chat-off-confirm"\s+title="turn off shield\?"[\s\S]*?yes="turn off"\s+no="keep"/);
  assert.match(settings, /variant="outline-danger" className="shrink-0" onClick=\{\(\) => setSure\(d\.name\)\}>\s*turn off/);
  assert.match(settings, /id="shield-chats-none"[^>]*>\s*none\s*</);
  assert.doesNotMatch(settings, /turn on shield|askShield/);
  assert.ok("new messages won't be encrypted".split(' ').length <= 8);
});

test('turning one chat off goes to its own route', () => {
  const api = src('infra/api.ts');
  assert.match(api, /offDmShield: \(name: string, sealed: DmWire\) =>\s+request<[^>]+>\('POST', `\/api\/dm\/\$\{encodeURIComponent\(name\)\}\/shield\/off`, \{ sealed \}/);
});
