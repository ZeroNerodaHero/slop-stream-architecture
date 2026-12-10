import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { b64u, fromHex, toHex } from '../src/infra/shield/codec.ts';
import { STORES } from '../src/infra/shield/db.ts';
import { derive, deriveFromSeed, seedOf } from '../src/infra/shield/keys.ts';
import { linkFor, openLink, sealLink, seedFromLink, type SelfRecord, withoutLink } from '../src/infra/shield/keystore.ts';
import {
  aaguidLabel,
  aaguidOf,
  credHashOf,
  getOptions,
  normalizePrf,
  openSeed,
  PasskeyError,
  passkeyAad,
  passkeyLabel,
  prfInput,
  prfOutput,
  rowFor,
  supportFrom,
  wrapKeyBytes,
  wrapSeed
} from '../src/infra/shield/passkey.ts';
import { useSeedWith } from '../src/infra/shield/seed-use.ts';
import { isPhone, kitFileName, kitText, logoutWarningFrom, sheetOptions } from '../src/infra/shield/unlock-logic.ts';

const U = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'shield-unlock-vectors.json'), 'utf8'));
const V = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'shield-vectors.json'), 'utf8'));
const P = U.passkey;
const seed = fromHex(U.seed_hex);
const credId = b64u.decode(P.cred_id_b64u);
const prfSalt = b64u.decode(P.prf_salt_b64u);
const prfOut = fromHex(P.prf_output_hex);
const kid = b64u.decode(U.kid_b64u);
const credHash = credHashOf(credId);
const row = { prf_salt: P.prf_salt_b64u, kid: U.kid_b64u, iv: P.iv_b64u, ct: P.ct_b64u };

test('U-18 the passkey vectors reproduce byte for byte', async () => {
  assert.equal(toHex(seedOf(U.phrase)), U.seed_hex);
  assert.equal(b64u.encode(deriveFromSeed(seed, U.account).kid), U.kid_b64u);
  assert.equal(toHex(credHash), P.cred_hash_hex);
  assert.equal(b64u.encode(prfInput(prfSalt)), P.prf_input_b64u);
  assert.equal(toHex(wrapKeyBytes(prfOut, prfSalt, U.account, credHash)), P.wrap_key_hex);
  assert.equal(toHex(passkeyAad(U.account, credHash, kid)), P.aad_hex);
  const wrapped = await wrapSeed(seed, prfOut, { prfSalt, accountId: U.account, credHash, kid }, b64u.decode(P.iv_b64u));
  assert.equal(b64u.encode(wrapped.ct), P.ct_b64u);
  assert.equal(wrapped.ct.length, P.ct_len);
  assert.ok(wrapped.back);
  assert.equal(toHex(await openSeed(row, credHash, prfOut, U.account)), U.seed_hex);
});

test('U-18 a fresh wrap uses a fresh iv and still opens', async () => {
  const a = await wrapSeed(seed, prfOut, { prfSalt, accountId: U.account, credHash, kid });
  const b = await wrapSeed(seed, prfOut, { prfSalt, accountId: U.account, credHash, kid });
  assert.notEqual(b64u.encode(a.iv), b64u.encode(b.iv));
  const opened = await openSeed({ ...row, iv: b64u.encode(a.iv), ct: b64u.encode(a.ct) }, credHash, prfOut, U.account);
  assert.equal(toHex(opened), U.seed_hex);
});

const fails = async (work: Promise<unknown>) => {
  await assert.rejects(work, (err: unknown) => err instanceof PasskeyError && err.why === 'gcm');
};

test('U-19 tampering with the kid, account, cred hash or ct fails', async () => {
  await fails(openSeed({ ...row, kid: b64u.encode(new Uint8Array(16)) }, credHash, prfOut, U.account));
  await fails(openSeed(row, credHash, prfOut, '22222222-2222-4222-8222-222222222222'));
  await fails(openSeed(row, credHashOf(new Uint8Array(20).fill(0xc2)), prfOut, U.account));
  const flipped = b64u.decode(P.ct_b64u);
  flipped[5] = (flipped[5] ?? 0) ^ 1;
  await fails(openSeed({ ...row, ct: b64u.encode(flipped) }, credHash, prfOut, U.account));
  await fails(openSeed(row, credHash, new Uint8Array(32).fill(0x9e), U.account));
});

test('U-19 only a 32-byte prf output is accepted, in any shape', () => {
  const refused = (x: unknown) => assert.throws(() => prfOutput(x), (err: unknown) => err instanceof PasskeyError && err.why === 'no-prf');
  refused(new Uint8Array(31));
  refused(new Uint8Array(33));
  refused(undefined);
  refused('nope');
  const plain = Array.from(prfOut);
  assert.equal(toHex(prfOutput(plain)), P.prf_output_hex);
  assert.equal(toHex(prfOutput(prfOut.buffer.slice(0))), P.prf_output_hex);
  const big = new Uint8Array(40);
  big.set(prfOut, 4);
  assert.equal(toHex(normalizePrf(new Uint8Array(big.buffer, 4, 32))), P.prf_output_hex);
  assert.equal(toHex(normalizePrf(new DataView(big.buffer, 4, 32))), P.prf_output_hex);
});

test('U-19 get() asks each passkey for its own prf input and rows are found by cred hash', () => {
  const passkey = { cred_id: P.cred_id_b64u, prf_salt: P.prf_salt_b64u, transports: ['internal'] };
  const options = getOptions({ rpId: 'nodentity.xyz', challenge: new Uint8Array(32), passkeys: [passkey] });
  const first = (options.extensions as { prf: { evalByCredential: Record<string, { first: Uint8Array }> } }).prf.evalByCredential[P.cred_id_b64u]?.first;
  assert.equal(b64u.encode(first ?? new Uint8Array()), P.prf_input_b64u);
  assert.equal(options.userVerification, 'required');
  const full = { ...passkey, ...row, cred_hash: b64u.encode(credHash), label: 'x', aaguid: null, created_at: 0, last_used_at: null };
  assert.equal(rowFor([full], credHash), full);
  assert.equal(rowFor([full], new Uint8Array(32)), null);
});

test('labels come from the aaguid map and the user agent', () => {
  const icloud = fromHex('fbfc3007154e4ecc8c0b6e020557d7bd');
  assert.equal(aaguidLabel(icloud), 'iCloud Keychain');
  assert.equal(aaguidLabel(new Uint8Array(16)), 'Passkey');
  assert.equal(aaguidLabel(fromHex('00112233445566778899aabbccddeeff')), 'Passkey');
  const authData = new Uint8Array(60);
  authData.set(icloud, 37);
  assert.equal(toHex(aaguidOf(authData) ?? new Uint8Array()), toHex(icloud));
  const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';
  assert.equal(passkeyLabel(icloud, iphone), 'iCloud Keychain · Safari on iPhone');
  assert.ok(passkeyLabel(icloud, iphone).length <= 40);
});

for (const name of ['alice', 'bob'] as const) {
  test(`U-22 deriveFromSeed equals derive for ${name}`, () => {
    const v = V[name];
    const a = derive(v.phrase, v.uuid);
    const b = deriveFromSeed(seedOf(v.phrase), v.uuid);
    for (const k of ['seed', 'xsk', 'xpk', 'edSeed', 'edpk', 'kid', 'cacheKey'] as const) assert.equal(toHex(b[k]), toHex(a[k]), k);
    assert.equal(b64u.encode(b.kid), v.kid_b64u);
  });
}

const fakeRecord = (accountId: string): SelfRecord => ({ id: 'self', accountId } as SelfRecord);

const harness = () => {
  const calls = { put: 0, keep: 0, ready: 0, seedKept: false };
  return {
    calls,
    deps: {
      put: async (body: { kid: string; created_ms: number }) => {
        calls.put++;
        return { key: { user_id: U.account, name: 'alice', kid: body.kid, x25519: '', ed25519: '', binding_sig: '', created_ms: body.created_ms } };
      },
      keep: async (_k: unknown, accountId: string, _at: number, s: Uint8Array) => {
        calls.keep++;
        calls.seedKept = toHex(s) === U.seed_hex;
        return fakeRecord(accountId);
      },
      ready: async () => {
        calls.ready++;
      },
      now: () => 1767225600000
    }
  };
};

const currentKey = { user_id: U.account, name: 'alice', kid: U.kid_b64u, x25519: '', ed25519: '', binding_sig: '', created_ms: 1767225600000 - 3 * 86400000 };

test('U-22 useSeed with the current kid makes no PUT', async () => {
  const { calls, deps } = harness();
  const out = await useSeedWith(deps, Uint8Array.from(seed), U.kid_b64u, U.account, currentKey);
  assert.equal(out.result, 'ok');
  assert.equal(calls.put, 0);
  assert.equal(calls.keep, 1);
  assert.equal(calls.ready, 1);
  assert.ok(calls.seedKept);
  assert.equal(out.key, currentKey);
});

test('U-22 a wrong kid is a mismatch and nothing is kept; setup puts once', async () => {
  const wrong = harness();
  const out = await useSeedWith(wrong.deps, Uint8Array.from(seed), b64u.encode(new Uint8Array(16)), U.account, currentKey);
  assert.equal(out.result, 'mismatch');
  assert.deepEqual([wrong.calls.put, wrong.calls.keep, wrong.calls.ready], [0, 0, 0]);
  const setup = harness();
  const made = await useSeedWith(setup.deps, Uint8Array.from(seed), null, U.account, null);
  assert.equal(made.result, 'ok');
  assert.equal(setup.calls.put, 1);
  assert.equal(made.key?.kid, U.kid_b64u);
});

test('U-23 the link copy round trips under a non-extractable key bound to the account', async () => {
  const link = await sealLink(seed, U.account);
  assert.equal(link.dk.extractable, false);
  assert.equal(link.iv.length, 12);
  assert.equal(link.sealed.length, 80);
  assert.equal(toHex(await openLink(link, U.account)), U.seed_hex);
  await assert.rejects(openLink(link, '22222222-2222-4222-8222-222222222222'));
  const again = await sealLink(seed, U.account);
  assert.notEqual(again.dk, link.dk);
  const record = { ...fakeRecord(U.account), link };
  assert.equal(toHex((await seedFromLink(record)) ?? new Uint8Array()), U.seed_hex);
  assert.equal(await seedFromLink(withoutLink(record)), null);
  assert.equal(await seedFromLink(fakeRecord(U.account)), null);
  await assert.rejects(sealLink(seed.slice(0, 32), U.account));
});

test('U-23 with the toggle off there is no link copy, and wipe clears the self store', async () => {
  assert.equal(await linkFor(seed, U.account, false), null);
  assert.equal(await linkFor(undefined, U.account, true), null);
  assert.ok(await linkFor(seed, U.account, true));
  assert.ok(STORES.includes('self'));
});

test('U-26 phone detection', () => {
  assert.equal(isPhone({ coarse: true, screenW: 390, screenH: 844 }), true);
  assert.equal(isPhone({ coarse: true, screenW: 820, screenH: 1180 }), false);
  assert.equal(isPhone({ coarse: true, screenW: 744, screenH: 1133 }), true);
  assert.equal(isPhone({ coarse: false, screenW: 390, screenH: 844 }), false);
  assert.equal(isPhone({ coarse: false, screenW: 1440, screenH: 900 }), false);
  assert.equal(isPhone({ coarse: false, screenW: 1440, screenH: 900, uaMobile: true }), true);
});

test('U-26 sheet options: desktop passkey then words, phone passkey, scan, words, tauri words only', () => {
  const browser = supportFrom({ hasApi: true, secure: true, capabilities: null, tauri: false, broken: false });
  assert.equal(browser, 'maybe');
  assert.deepEqual(sheetOptions({ phone: false, passkeysOn: true, passkeyShown: browser === 'maybe', linkOn: true }), ['passkey', 'words']);
  assert.deepEqual(sheetOptions({ phone: true, passkeysOn: true, passkeyShown: true, linkOn: true }), ['passkey', 'scan', 'words']);
  assert.deepEqual(sheetOptions({ phone: true, passkeysOn: true, passkeyShown: true, linkOn: false }), ['passkey', 'words']);
  assert.deepEqual(sheetOptions({ phone: true, passkeysOn: false, passkeyShown: true, linkOn: true }), ['scan', 'words']);
  const tauriMac = supportFrom({ hasApi: true, secure: true, capabilities: null, tauri: true, broken: true });
  assert.equal(tauriMac, 'no');
  assert.deepEqual(sheetOptions({ phone: false, passkeysOn: true, passkeyShown: tauriMac === 'maybe', linkOn: true }), ['words']);
  assert.equal(supportFrom({ hasApi: true, secure: true, capabilities: { 'extension:prf': false }, tauri: false, broken: false }), 'no');
  assert.equal(supportFrom({ hasApi: false, secure: true, capabilities: null, tauri: false, broken: false }), 'no');
  assert.equal(supportFrom({ hasApi: true, secure: false, capabilities: null, tauri: false, broken: false }), 'no');
});

test('logout warnings pick the right variant', () => {
  assert.equal(logoutWarningFrom({ ready: true, passkeysOn: false, passkeys: 0, logins: 1 }), 'last');
  assert.equal(logoutWarningFrom({ ready: true, passkeysOn: false, passkeys: 0, logins: 2 }), 'none');
  assert.equal(logoutWarningFrom({ ready: true, passkeysOn: true, passkeys: 1, logins: 1 }), 'toast');
  assert.equal(logoutWarningFrom({ ready: true, passkeysOn: true, passkeys: 0, logins: 3 }), 'note');
  assert.equal(logoutWarningFrom({ ready: true, passkeysOn: true, passkeys: 0, logins: 1 }), 'last');
  assert.equal(logoutWarningFrom({ ready: false, passkeysOn: true, passkeys: 0, logins: 1 }), 'none');
});

test('the recovery kit file holds the name, date and numbered words', () => {
  const text = kitText('alice', U.phrase.split(' '), new Date('2026-12-09T12:00:00Z'));
  assert.match(text, /account: alice/);
  assert.match(text, /made: 2026-12-09/);
  assert.match(text, /^ 1\. abandon$/m);
  assert.match(text, /^12\. about$/m);
  assert.match(text, /Anyone with these words can read your private messages/);
  assert.equal(kitFileName('alice'), 'nodentity-recovery-kit-alice.txt');
});
