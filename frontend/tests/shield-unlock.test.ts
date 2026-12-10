import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { b64u, fromHex, toHex } from '../src/infra/shield/codec.ts';
import { STORES } from '../src/infra/shield/db.ts';
import { derive, deriveFromSeed, publicOf, seedOf, toWire, verifyBinding } from '../src/infra/shield/keys.ts';
import { unlockPlan } from '../src/infra/shield/unlock.ts';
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
import jsQR from 'jsqr';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

import { cat } from '../src/infra/shield/codec.ts';
import {
  checkPayload,
  foldCode,
  formatCode,
  linkCommit,
  linkKeys,
  linkPayload,
  linkSecret,
  linkShared,
  linkTranscript,
  openPayload,
  parseCode,
  parseFragment,
  parseLinkInput,
  parseQrUrl,
  qrUrl,
  randomCode,
  receiveSeed,
  sealPayload
} from '../src/infra/shield/link.ts';
import { ephemeral } from '../src/infra/shield/primitives.ts';
import { qrBytes, qrNumeric } from '../src/infra/shield/qr.ts';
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

const createdMs = 1767225600000;

for (const name of ['link_qr', 'link_code'] as const) {
  test(`U-20 ${name} vectors reproduce: commit, transcript, shared, key, sas, ct`, async () => {
    const v = U[name];
    const linkId = b64u.decode(v.link_id_b64u);
    const c = ephemeral(fromHex(v.creator_sk_hex));
    const j = ephemeral(fromHex(v.joiner_sk_hex));
    assert.equal(b64u.encode(c.pk), v.creator_epk_b64u);
    assert.equal(b64u.encode(j.pk), v.joiner_epk_b64u);
    assert.equal(toHex(linkCommit(linkId, c.pk)), v.commit_hex);
    const T = linkTranscript(U.account, linkId, v.via, c.pk, j.pk);
    assert.equal(createHash('sha256').update(T).digest('hex'), v.transcript_sha256_hex);
    const shared = linkShared(c.sk, j.pk);
    assert.equal(toHex(shared), v.shared_hex);
    assert.equal(toHex(linkShared(j.sk, c.pk)), v.shared_hex);
    const s = v.via === 1 ? linkSecret(1, fromHex(v.secret_hex)) : linkSecret(2, new TextDecoder().decode(fromHex(v.secret_hex)).toLowerCase());
    assert.equal(toHex(s), v.secret_hex);
    const keys = linkKeys(shared, s, T);
    assert.equal(toHex(keys.key), v.key_hex);
    assert.equal(keys.sas.emoji.join(''), v.sas_emoji);
    assert.equal(keys.sas.digits, v.sas_digits);
    const payload = linkPayload(seed, kid, createdMs);
    assert.equal(payload.length, v.payload_len);
    const sealed = await sealPayload(keys.key, payload, T, b64u.decode(v.iv_b64u));
    assert.equal(b64u.encode(sealed.ct), v.ct_b64u);
    assert.equal(sealed.ct.length, v.ct_len);
    assert.equal(toHex(await openPayload(keys.key, sealed.iv, sealed.ct, T)), toHex(payload));
  });
}

test('U-20 a different secret changes the sas, a zero shared secret throws, a swapped epk fails', async () => {
  const v = U.link_qr;
  const linkId = b64u.decode(v.link_id_b64u);
  const c = ephemeral(fromHex(v.creator_sk_hex));
  const j = ephemeral(fromHex(v.joiner_sk_hex));
  const T = linkTranscript(U.account, linkId, 1, c.pk, j.pk);
  const shared = linkShared(c.sk, j.pk);
  const right = linkKeys(shared, fromHex(v.secret_hex), T);
  const wrong = linkKeys(shared, new Uint8Array(16).fill(0x34), T);
  assert.notEqual(wrong.sas.digits, right.sas.digits);
  assert.throws(() => linkKeys(new Uint8Array(32), fromHex(v.secret_hex), T));
  assert.throws(() => linkShared(c.sk, new Uint8Array(32)));
  const viaCode = linkTranscript(U.account, linkId, 2, c.pk, j.pk);
  assert.notEqual(toHex(linkKeys(shared, fromHex(v.secret_hex), viaCode).key), toHex(right.key));
  const mallory = ephemeral(new Uint8Array(32).fill(0x23));
  const swapped = linkTranscript(U.account, linkId, 1, c.pk, mallory.pk);
  const theirs = linkKeys(linkShared(c.sk, mallory.pk), fromHex(v.secret_hex), swapped);
  assert.notEqual(theirs.sas.digits, right.sas.digits);
  await assert.rejects(openPayload(theirs.key, b64u.decode(v.iv_b64u), b64u.decode(v.ct_b64u), T));
  assert.throws(() => linkSecret(1, new Uint8Array(15)));
  assert.throws(() => linkSecret(2, 'ILOU1'));
});

test('U-21 the receiver refuses a wrong version, length or kid, and keeps nothing', async () => {
  const good = linkPayload(seed, kid, createdMs);
  const ok = checkPayload(good, U.account, U.kid_b64u);
  assert.ok(ok.ok && toHex(ok.seed) === U.seed_hex && ok.createdMs === createdMs);
  const v2 = Uint8Array.from(good);
  v2[0] = 2;
  assert.deepEqual(checkPayload(v2, U.account, U.kid_b64u), { ok: false, why: 'bad' });
  assert.deepEqual(checkPayload(good.slice(0, 88), U.account, U.kid_b64u), { ok: false, why: 'bad' });
  assert.deepEqual(checkPayload(cat(good, new Uint8Array(1)), U.account, U.kid_b64u), { ok: false, why: 'bad' });
  const otherKid = cat(good.slice(0, 65), new Uint8Array(16), good.slice(81));
  assert.deepEqual(checkPayload(otherKid, U.account, U.kid_b64u), { ok: false, why: 'stale' });
  assert.deepEqual(checkPayload(good, U.account, b64u.encode(new Uint8Array(16))), { ok: false, why: 'stale' });
  assert.deepEqual(checkPayload(good, '22222222-2222-4222-8222-222222222222', U.kid_b64u), { ok: false, why: 'stale' });
  assert.deepEqual(checkPayload(good, U.account, null), { ok: false, why: 'stale' });
  for (const [payload, server] of [
    [v2, U.kid_b64u],
    [otherKid, U.kid_b64u],
    [good, b64u.encode(new Uint8Array(16))]
  ] as const) {
    const { calls, deps } = harness();
    const result = await receiveSeed(deps, payload, U.account, { ...currentKey, kid: server });
    assert.notEqual(result, 'ok');
    assert.deepEqual([calls.put, calls.keep, calls.ready], [0, 0, 0], 'nothing is written');
  }
  const { calls, deps } = harness();
  assert.equal(await receiveSeed(deps, good, U.account, currentKey), 'ok');
  assert.deepEqual([calls.put, calls.keep, calls.ready], [0, 1, 1], 'unlock by link makes no PUT');
  assert.ok(calls.seedKept);
});

const render = (size: number, dark: readonly boolean[], scale = 4) => {
  const quiet = 4;
  const w = (size + quiet * 2) * scale;
  const data = new Uint8ClampedArray(w * w * 4).fill(255);
  dark.forEach((on, i) => {
    if (!on) return;
    const mx = (i % size) + quiet;
    const my = Math.floor(i / size) + quiet;
    for (let y = my * scale; y < (my + 1) * scale; y++)
      for (let x = mx * scale; x < (mx + 1) * scale; x++) {
        const p = (y * w + x) * 4;
        data[p] = data[p + 1] = data[p + 2] = 0;
      }
  });
  return { data, w };
};

test('U-24 byte-mode qr decodes with jsqr for versions 4, 5 and 6', () => {
  const texts = [`https://nodentity.xyz/link#${'A'.repeat(23)}`, U.qr_url, `https://nodentity.xyz/link#${'B'.repeat(68)}`];
  const versions = texts.map((text) => {
    const q = qrBytes(text);
    const { data, w } = render(q.size, q.dark);
    const read = jsQR(data, w, w, { inversionAttempts: 'dontInvert' });
    assert.equal(read?.data, text, `version ${q.version}`);
    return q.version;
  });
  assert.deepEqual(versions, [4, 5, 6]);
  assert.equal(U.qr_url.length, 73);
  assert.throws(() => qrBytes('x'.repeat(107)));
});

test('U-24 the numeric safety-code qr is unchanged', () => {
  const hash = (digits: string) => {
    const q = qrNumeric(digits);
    return `${q.size} ${createHash('sha256').update(q.dark.map((b) => (b ? '1' : '0')).join('')).digest('hex')}`;
  };
  assert.equal(hash('123456789012345678901234567890123456789012345678901234567890'), '25 833ed603c614a33809cb4ba43d3d2316efea6771cd97f224e9a168fa27b54037');
  assert.equal(hash('12345 67890 11111 22222 33333 44444 55555 66666 77777 88888 99999 00000'), '25 9503e122d968023660dd5f8ed42584d7f967d63d1e0fd852d21350e2a13fbaa8');
  assert.equal(hash('0'), '21 32abc30d4ccd5a17e34c2c9257c791352e1b4b35e3128c0a2aec5984f365dc3e');
});

test('U-25 the typed code folds case, o to 0 and i or l to 1; the hyphen is optional', () => {
  assert.deepEqual(parseCode('7k2qm-abcde'), { handle: '7K2QM', ts: 'ABCDE' });
  assert.deepEqual(parseCode('7K2QMABCDE'), { handle: '7K2QM', ts: 'ABCDE' });
  assert.deepEqual(parseCode(' oOiIl-LlI10 '), { handle: '00111', ts: '11110' });
  assert.equal(parseCode('7K2QM-ABCD'), null);
  assert.equal(parseCode('7K2QM-ABCDEF'), null);
  assert.equal(parseCode('7K2QM-ABCDU'), null);
  assert.equal(parseCode(''), null);
  assert.equal(foldCode('a-o-i-l'), 'A011');
  assert.equal(formatCode('7K2QM', 'ABCDE'), '7K2QM-ABCDE');
  for (let i = 0; i < 50; i++) {
    const code = `${randomCode()}${randomCode()}`;
    assert.match(code, /^[0-9A-HJKMNP-TV-Z]{10}$/);
    assert.ok(parseCode(code));
  }
});

test('a Permissions-Policy header must keep the camera and passkeys on self', () => {
  const script = path.join(import.meta.dirname, '..', 'scripts', 'permissions-policy.sh');
  const run = (input: string) => spawnSync('sh', [script, '-'], { input }).status;
  assert.equal(run('header Permissions-Policy "camera=(), geolocation=()"\n'), 1);
  assert.equal(run('header Permissions-Policy "camera=(self), publickey-credentials-get=(self)"\n'), 1);
  assert.equal(run('header Permissions-Policy "camera=(self), publickey-credentials-get=(self), publickey-credentials-create=(self)"\n'), 0);
  assert.equal(run('header Content-Security-Policy "default-src \'self\'"\n'), 0);
  assert.equal(spawnSync('sh', [script]).status, 0, 'the repo caddyfiles pass');
});

test('qr link urls round trip and refuse another origin, version or role', () => {
  const linkId = b64u.decode(U.link_qr.link_id_b64u);
  const qs = fromHex(U.link_qr.secret_hex);
  const url = qrUrl('https://nodentity.xyz', linkId, qs);
  assert.equal(url, U.qr_url);
  const got = parseQrUrl(url, 'https://nodentity.xyz');
  assert.ok(got && toHex(got.linkId) === toHex(linkId) && toHex(got.qs) === toHex(qs));
  assert.equal(parseQrUrl(url, 'https://evil.example'), null);
  assert.equal(parseQrUrl(url.replace('/link#', '/other#'), 'https://nodentity.xyz'), null);
  const v2 = b64u.encode(cat(new Uint8Array([2, 2]), linkId, qs));
  const role1 = b64u.encode(cat(new Uint8Array([1, 1]), linkId, qs));
  assert.equal(parseFragment(v2), null);
  assert.equal(parseFragment(role1), null);
  assert.equal(parseFragment(b64u.encode(cat(new Uint8Array([1, 2]), linkId))), null);
  assert.equal(parseFragment('!!'), null);
  assert.equal(parseLinkInput(url, 'https://nodentity.xyz')?.via, 1);
  assert.deepEqual(parseLinkInput('7k2qm-abcde', 'https://nodentity.xyz'), { via: 2, handle: '7K2QM', ts: 'ABCDE' });
  assert.equal(parseLinkInput('nope', 'https://nodentity.xyz'), null);
});

const UV = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'shield-unlock-vectors.json'), 'utf8'));
const DAY = 24 * 60 * 60 * 1000;
const CREATED = 1767225600000;

test('the unlock vector phrase derives the vector seed and kid', () => {
  const keys = derive(UV.phrase, UV.account);
  assert.equal(toHex(keys.seed), UV.seed_hex);
  assert.equal(b64u.encode(keys.kid), UV.kid_b64u);
});

test('words that match the server kid unlock locally with the stored created_ms', () => {
  const keys = derive(UV.phrase, UV.account);
  const kid = b64u.encode(keys.kid);
  for (const later of [DAY + 1, 3 * DAY, 400 * DAY]) {
    const plan = unlockPlan(kid, { kid, created_ms: CREATED }, CREATED + later);
    assert.deepEqual(plan, { put: false, createdMs: CREATED });
    assert.ok(verifyBinding(publicOf(keys, UV.account, plan.createdMs)));
  }
});

test('words for a new key or no server key still put with a fresh created_ms', () => {
  const keys = derive(UV.phrase, UV.account);
  const kid = b64u.encode(keys.kid);
  const now = CREATED + 3 * DAY;
  assert.deepEqual(unlockPlan(kid, null, now), { put: true, createdMs: now });
  assert.deepEqual(unlockPlan(kid, undefined, now), { put: true, createdMs: now });
  assert.deepEqual(unlockPlan(kid, { kid: b64u.encode(new Uint8Array(16)), created_ms: CREATED }, now), { put: true, createdMs: now });
  const wire = toWire(publicOf(keys, UV.account, unlockPlan(kid, null, now).createdMs));
  assert.equal(wire.created_ms, now);
  assert.equal(wire.kid, UV.kid_b64u);
});
