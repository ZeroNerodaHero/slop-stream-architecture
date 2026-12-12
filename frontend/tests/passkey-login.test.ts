import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import type { ShieldPasskey } from '../src/infra/api.ts';
import { b64u, fromHex, random } from '../src/infra/shield/codec.ts';
import { credHashOf, prfInput, wrapSeed } from '../src/infra/shield/passkey.ts';
import { isLoginSalt, LOGIN_PRF_SALT, loginCreateOptions, loginGetOptions, seedFromLogin } from '../src/infra/shield/passkey-login.ts';
import { askOnOpen, autoOpenSheet } from '../src/infra/shield/unlock-logic.ts';

const U = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'shield-unlock-vectors.json'), 'utf8'));
const seed = fromHex(U.seed_hex);
const kid = U.kid_b64u as string;
const account = U.account as string;

const locked = { state: 'locked', id: account, opened: null, unlockOn: true, path: '/', passkeyLogin: false };

test('flag off: a locked shield after login still opens the unlock sheet once', () => {
  assert.equal(autoOpenSheet(locked), true);
  assert.equal(autoOpenSheet({ ...locked, opened: account }), false);
  assert.equal(autoOpenSheet({ ...locked, opened: 'someone-else' }), true);
  assert.equal(autoOpenSheet({ ...locked, path: '/link' }), false);
  assert.equal(autoOpenSheet({ ...locked, unlockOn: false }), false);
  assert.equal(autoOpenSheet({ ...locked, id: null }), false);
  assert.equal(autoOpenSheet({ ...locked, state: 'ready' }), false);
});

test('flag on: a locked shield after login does not open the unlock sheet', () => {
  assert.equal(autoOpenSheet({ ...locked, passkeyLogin: true }), false);
  assert.equal(autoOpenSheet({ ...locked, passkeyLogin: true, opened: 'someone-else' }), false);
});

test('the shield state watcher asks the decision with the passkey login flag', () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, '../src/infra/atoms/shield-state.ts'), 'utf8');
  const watcher = src.slice(src.indexOf('store.sub(shieldStateAtom'), src.indexOf('let askedFor'));
  assert.match(watcher, /passkeyLogin: store\.get\(passkeyLoginOnAtom\)/);
  assert.match(watcher, /if \(!autoOpenSheet\(auto\)\) return;/);
  assert.match(src, /passkeyLoginOnAtom = atom\(\(get\) => \{\s*const config = get\(shieldConfigAtom\);\s*return !!config\?\.enabled\.passkey_login && !!config\.allowed;/);
});

test('flag on: a shielded chat asks to unlock once per open, never in a loop', () => {
  const base = { passkeyLogin: true, unlockOn: true, state: 'locked', chat: 'dm:ann', asked: null };
  assert.equal(askOnOpen(base), true);
  assert.equal(askOnOpen({ ...base, asked: 'dm:ann' }), false);
  assert.equal(askOnOpen({ ...base, asked: 'group:fish' }), true);
  assert.equal(askOnOpen({ ...base, chat: null }), false);
  assert.equal(askOnOpen({ ...base, state: 'ready' }), false);
  assert.equal(askOnOpen({ ...base, unlockOn: false }), false);
  assert.equal(askOnOpen({ ...base, passkeyLogin: false }), false);
});

test('the login salt is fixed, public and versioned', () => {
  const want = createHash('sha256').update('nodentity/shield/v1/login-prf-salt').digest();
  assert.deepEqual(Buffer.from(LOGIN_PRF_SALT), want);
  assert.equal(isLoginSalt(b64u.encode(want)), true);
  assert.equal(isLoginSalt(b64u.encode(random(32))), false);
});

test('the login get() is discoverable, uv preferred, and asks the login prf', () => {
  const challenge = random(32);
  const o = loginGetOptions({ rpId: 'nodentity.xyz', challenge });
  assert.equal(o.rpId, 'nodentity.xyz');
  assert.equal(o.userVerification, 'preferred');
  assert.deepEqual(o.allowCredentials, []);
  assert.deepEqual(o.challenge, challenge);
  const prf = (o.extensions as { prf: { eval: { first: Uint8Array } } }).prf;
  assert.deepEqual(prf.eval.first, prfInput(LOGIN_PRF_SALT));
  assert.equal('evalByCredential' in prf, false);
});

test('the login create() needs a resident key, keeps the account handle and excludes known passkeys', () => {
  const userId = random(16);
  const known = b64u.encode(random(20));
  const o = loginCreateOptions({ rpId: 'localhost', userId, name: 'billy', challenge: random(32), exclude: [known] });
  assert.equal(o.authenticatorSelection?.residentKey, 'required');
  assert.deepEqual(o.user.id, userId);
  assert.equal(o.user.name, 'billy');
  assert.deepEqual(
    o.excludeCredentials?.map((c) => b64u.encode(new Uint8Array(c.id as ArrayBuffer))),
    [known]
  );
  assert.deepEqual((o.extensions as { prf: { eval: { first: Uint8Array } } }).prf.eval.first, prfInput(LOGIN_PRF_SALT));
});

const rowOf = async (credId: Uint8Array, prfOut: Uint8Array, prfSalt: Uint8Array = LOGIN_PRF_SALT): Promise<ShieldPasskey> => {
  const credHash = credHashOf(credId);
  const wrapped = await wrapSeed(seed, prfOut, { prfSalt, accountId: account, credHash, kid: b64u.decode(kid) });
  return {
    cred_hash: b64u.encode(credHash),
    cred_id: b64u.encode(credId),
    prf_salt: b64u.encode(prfSalt),
    kid,
    iv: b64u.encode(wrapped.iv),
    ct: b64u.encode(wrapped.ct),
    label: 'key',
    aaguid: null,
    transports: [],
    created_at: 0,
    last_used_at: null
  };
};

test('the login prf unlocks the row matched by cred hash', async () => {
  const mine = random(24);
  const other = random(24);
  const prfOut = random(32);
  const rows = [await rowOf(other, random(32)), await rowOf(mine, prfOut)];
  const got = await seedFromLogin({ passkeys: rows, credHash: credHashOf(mine), prfOut, accountId: account, kid });
  assert.ok(got);
  assert.equal(got.row.cred_id, b64u.encode(mine));
  assert.deepEqual(got.seed, seed);
});

test('without prf, a row, the login salt or the right kid it stays locked', async () => {
  const cred = random(24);
  const prfOut = random(32);
  const row = await rowOf(cred, prfOut);
  const credHash = credHashOf(cred);
  assert.equal(await seedFromLogin({ passkeys: [row], credHash, prfOut: null, accountId: account, kid }), null);
  assert.equal(await seedFromLogin({ passkeys: [], credHash, prfOut, accountId: account, kid }), null);
  assert.equal(await seedFromLogin({ passkeys: [row], credHash: credHashOf(random(24)), prfOut, accountId: account, kid }), null);
  assert.equal(await seedFromLogin({ passkeys: [row], credHash, prfOut: random(32), accountId: account, kid }), null);
  assert.equal(await seedFromLogin({ passkeys: [row], credHash, prfOut, accountId: account, kid: b64u.encode(random(16)) }), null);
  assert.equal(await seedFromLogin({ passkeys: [row], credHash, prfOut, accountId: account, kid: null }), null);
  const oldSalt = await rowOf(cred, prfOut, random(32));
  assert.equal(await seedFromLogin({ passkeys: [oldSalt], credHash, prfOut, accountId: account, kid }), null);
});
