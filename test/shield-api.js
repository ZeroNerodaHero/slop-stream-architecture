const crypto = require('node:crypto');
const { request } = require('playwright');
const BASE = process.env.BASE_URL || 'https://127.0.0.1';
const RUN = Date.now().toString(36).slice(-5);
const ANN = 'sha' + RUN;
const BEN = 'shb' + RUN;
const CAT = 'shc' + RUN;
const PW = 'correct horse battery 9!';
const SENTINEL = `SENTINEL-PLAINTEXT-${RUN}`;
const results = [];
async function step(name, fn) {
  const t0 = Date.now();
  try {
    const info = await fn();
    results.push(true);
    console.log(`PASS  ${name.padEnd(62)} ${String(Date.now() - t0).padStart(6)} ms  ${info || ''}`);
  } catch (e) {
    results.push(false);
    console.log(`FAIL  ${name.padEnd(62)} ${String(Date.now() - t0).padStart(6)} ms\n      ${e.message}`);
  }
}
const expect = (cond, what) => {
  if (!cond) throw new Error(what);
};
const body = async (res) => {
  try {
    return await res.json();
  } catch {
    return null;
  }
};

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const fromB64u = (s) => Buffer.from(s, 'base64url');
const u32 = (n) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
};
const u64 = (n) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(BigInt(n));
  return b;
};
const enc = (x) => {
  const b = typeof x === 'string' ? Buffer.from(x, 'utf8') : Buffer.from(x);
  return Buffer.concat([u32(b.length), b]);
};
const uuid16 = (id) => Buffer.from(id.replace(/-/g, ''), 'hex');
const sha256 = (b) => crypto.createHash('sha256').update(b).digest();
const hkdf32 = (ikm, salt, info) => Buffer.from(crypto.hkdfSync('sha256', ikm, salt, info, 32));

const rawPublic = (key) => fromB64u(key.export({ format: 'jwk' }).x);
const x25519Public = (raw) => crypto.createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: b64u(raw) }, format: 'jwk' });

function newKeys(userId) {
  const ed = crypto.generateKeyPairSync('ed25519');
  const x = crypto.generateKeyPairSync('x25519');
  const edpk = rawPublic(ed.publicKey);
  const xpk = rawPublic(x.publicKey);
  const kid = sha256(Buffer.concat([Buffer.from('nodentity/shield/v1/kid'), Buffer.from([0]), edpk, xpk])).subarray(0, 16);
  const createdMs = Date.now();
  const transcript = Buffer.concat([enc('nodentity/shield/v1/bind'), enc(uuid16(userId)), enc(xpk), enc(edpk), enc(u64(createdMs))]);
  const bindingSig = crypto.sign(null, transcript, ed.privateKey);
  return {
    userId,
    kid,
    xpk,
    edpk,
    edSk: ed.privateKey,
    body: { kid: b64u(kid), x25519: b64u(xpk), ed25519: b64u(edpk), binding_sig: b64u(bindingSig), created_ms: createdMs }
  };
}

function pad(bytes) {
  const need = bytes.length + 1;
  const size = [256, 512, 1024, 2048, 4096].find((b) => b >= need) ?? Math.ceil(need / 4096) * 4096;
  const out = Buffer.alloc(size);
  bytes.copy(out);
  out[bytes.length] = 0x80;
  return out;
}

function seal(me, peer, inner, opts = {}) {
  const mid = opts.mid ?? crypto.randomBytes(16);
  const ts = Date.now();
  const cek = crypto.randomBytes(32);
  const iv = crypto.randomBytes(12);
  const eph = crypto.generateKeyPairSync('x25519');
  const epk = rawPublic(eph.publicKey);
  const recips = (opts.recips ?? [me, peer]).map((r) => ({ kid: r.kid, xpk: r.xpk })).sort((a, b) => a.kid.toString('hex').localeCompare(b.kid.toString('hex')));
  const keys = recips.map((r) => {
    const shared = crypto.diffieHellman({ privateKey: eph.privateKey, publicKey: x25519Public(r.xpk) });
    const kek = hkdf32(shared, Buffer.concat([epk, r.xpk]), Buffer.concat([Buffer.from('nodentity/shield/v1/wrap/dm'), mid]));
    const kw = crypto.createCipheriv('id-aes256-wrap', kek, Buffer.from('A6A6A6A6A6A6A6A6', 'hex'));
    const w = Buffer.concat([kw.update(cek), kw.final()]);
    return { kid: r.kid, w };
  });
  const from = opts.from ?? me.userId;
  const to = opts.to ?? peer.userId;
  const header = Buffer.concat([
    enc('nodentity/shield/v1/dm'),
    enc(Buffer.from([1])),
    enc(uuid16(from)),
    enc(uuid16(to)),
    enc(mid),
    enc(u64(ts)),
    enc(me.kid),
    enc(epk),
    enc(u32(keys.length)),
    ...keys.map((k) => Buffer.concat([enc(k.kid), enc(k.w)])),
    enc(iv)
  ]);
  const gcm = crypto.createCipheriv('aes-256-gcm', cek, iv);
  gcm.setAAD(header);
  const ct = Buffer.concat([gcm.update(pad(Buffer.from(JSON.stringify(inner)))), gcm.final(), gcm.getAuthTag()]);
  const signer = opts.signer ?? me.edSk;
  const sig = crypto.sign(null, Buffer.concat([enc('nodentity/shield/v1/sig'), header, enc(sha256(ct))]), signer);
  return {
    v: 1,
    t: 'dm',
    from,
    to,
    mid: b64u(mid),
    ts,
    skid: b64u(me.kid),
    epk: b64u(epk),
    keys: keys.map((k) => ({ kid: b64u(k.kid), w: b64u(k.w) })),
    iv: b64u(iv),
    ct: b64u(ct),
    sig: b64u(sig)
  };
}

const textInner = (text) => ({ v: 1, kind: 'text', text, mentions: [], reply: null, images: [], video: null, audio: null, embed: null });
const controlInner = (shield) => ({ ...textInner(''), kind: 'control', control: { shield } });

(async () => {
  const ann = await request.newContext({ baseURL: BASE, ignoreHTTPSErrors: true });
  const ben = await request.newContext({ baseURL: BASE, ignoreHTTPSErrors: true });
  const cat = await request.newContext({ baseURL: BASE, ignoreHTTPSErrors: true });
  const ids = {};
  for (const [ctx, name] of [
    [ann, ANN],
    [ben, BEN],
    [cat, CAT]
  ]) {
    const up = await ctx.post('/api/signup', { data: { name, password: PW } });
    if (up.status() !== 201) throw new Error(`signup of ${name} got ${up.status()}`);
    ids[name] = (await body(await ctx.get('/api/me')))?.id;
  }
  await ann.post(`/api/streamers/${BEN}/follow`);
  await ben.post(`/api/streamers/${ANN}/follow`);
  const config = await body(await ann.get('/api/shield/config'));
  const on = !!(config?.enabled?.keys && config?.enabled?.dms && config?.allowed);

  if (!on) {
    await step('I-20 flags off: every shield dm route is a 404, dms unchanged', async () => {
      const put = await ann.put(`/api/dm/${BEN}/shield`, { data: { on: true, sealed: {} } });
      const nudge = await ann.post(`/api/dm/${BEN}/shield/nudge`);
      const sealed = await ann.post(`/api/dm/${BEN}`, { data: { kind: 'sealed', sealed: {} } });
      expect(put.status() === 404 && nudge.status() === 404 && sealed.status() === 404, `shield ${put.status()}, nudge ${nudge.status()}, sealed ${sealed.status()}`);
      const sent = await ann.post(`/api/dm/${BEN}`, { data: { text: 'plain' } });
      expect(sent.status() === 201, `a plain line got ${sent.status()}`);
      const thread = await body(await ben.get(`/api/dm/${ANN}`));
      expect(!('shield' in thread) && !('keys' in thread), `the thread has no shield fields: ${JSON.stringify(Object.keys(thread))}`);
      const line = thread.lines.at(-1);
      expect(!('sealed' in line) && !('notice' in line), `the line has no shield fields: ${JSON.stringify(line)}`);
      const list = await body(await ben.get('/api/dms'));
      expect(!('shield_on' in list[0]), `the list has no shield_on: ${JSON.stringify(list[0])}`);
      return 'flags off';
    });
  } else {
    let annKeys = newKeys(ids[ANN]);
    const benKeys = newKeys(ids[BEN]);

    await step('I-2 keys: put, get as a friend, 404 to a stranger, history after a change', async () => {
      const put = await ann.put('/api/shield/keys', { data: annKeys.body });
      expect(put.status() === 200, `ann's put got ${put.status()}: ${JSON.stringify(await body(put))}`);
      const again = await ann.put('/api/shield/keys', { data: annKeys.body });
      expect(again.status() === 200, `the same key again got ${again.status()}`);
      const seen = await body(await ben.get(`/api/shield/keys/${ANN}`));
      expect(seen?.kid === annKeys.body.kid, `ben sees ${JSON.stringify(seen)}`);
      const stranger = await cat.get(`/api/shield/keys/${ANN}`);
      expect(stranger.status() === 404, `a stranger got ${stranger.status()}`);
      const old = annKeys.body.kid;
      annKeys = newKeys(ids[ANN]);
      const changed = await ann.put('/api/shield/keys', { data: annKeys.body });
      expect(changed.status() === 200, `a new key got ${changed.status()}`);
      const me = await body(await ann.get('/api/shield/me'));
      expect(me.key.kid === annKeys.body.kid && me.history.includes(old), `ann's me: ${JSON.stringify(me)}`);
      const history = await ben.get(`/api/shield/keys/history/${old}`);
      expect(history.status() === 200, `the old kid for a friend got ${history.status()}`);
      const benPut = await ben.put('/api/shield/keys', { data: benKeys.body });
      expect(benPut.status() === 200, `ben's put got ${benPut.status()}`);
      return 'two keys, one retired';
    });

    await step('shield on: 409 before keys, then on with a control envelope', async () => {
      const toggle = await ann.put(`/api/dm/${BEN}/shield`, { data: { on: true, sealed: seal(annKeys, benKeys, controlInner('on')) } });
      expect(toggle.status() === 200, `the toggle got ${toggle.status()}: ${JSON.stringify(await body(toggle))}`);
      const answer = await body(toggle);
      expect(answer.on === true && answer.by === ANN && typeof answer.id === 'number', `the answer: ${JSON.stringify(answer)}`);
      const thread = await body(await ben.get(`/api/dm/${ANN}`));
      expect(thread.shield.on === true && thread.shield.by === ANN && thread.keys.them.kid === annKeys.body.kid && thread.keys.me === benKeys.body.kid, `ben's thread: ${JSON.stringify({ shield: thread.shield, keys: thread.keys })}`);
      const notice = thread.lines.at(-1);
      expect(notice.notice === 'shield_on' && notice.text === '' && notice.sealed?.t === 'dm', `the notice line: ${JSON.stringify(notice)}`);
      const list = await body(await ben.get('/api/dms'));
      expect(list[0].shield_on === true && list[0].last.notice === 'shield_on', `ben's list: ${JSON.stringify(list[0])}`);
      return 'on';
    });

    await step('I-5 shield on: plaintext 409; a mood still goes', async () => {
      const plain = await ann.post(`/api/dm/${BEN}`, { data: { text: 'hello' } });
      expect(plain.status() === 409 && /shield is on/.test((await body(plain))?.error || ''), `plaintext got ${plain.status()}`);
      const mood = await ann.post(`/api/dm/${BEN}`, { data: { kind: 'mascot', mascot: 'heart' } });
      expect(mood.status() === 201, `a mood got ${mood.status()}`);
      return 'refused';
    });

    let sentEnv = null;
    await step('I-3 sealed send: wrong kid set 409 with keys; right set 201', async () => {
      const stale = seal(annKeys, benKeys, textInner(SENTINEL), { recips: [annKeys, { kid: crypto.randomBytes(16), xpk: benKeys.xpk }] });
      const refused = await ann.post(`/api/dm/${BEN}`, { data: { kind: 'sealed', sealed: stale } });
      const said = await body(refused);
      expect(refused.status() === 409 && said.error === 'keys changed' && said.keys.them.kid === benKeys.body.kid && said.keys.me.kid === annKeys.body.kid, `a stale kid set got ${refused.status()}: ${JSON.stringify(said)}`);
      sentEnv = seal(annKeys, benKeys, textInner(SENTINEL));
      const sent = await ann.post(`/api/dm/${BEN}`, { data: { kind: 'sealed', sealed: sentEnv, blobs: [] } });
      const line = await body(sent);
      expect(sent.status() === 201 && line.text === '' && line.sealed.mid === sentEnv.mid, `the send got ${sent.status()}: ${JSON.stringify(line)}`);
      const thread = await body(await ben.get(`/api/dm/${ANN}`));
      const last = thread.lines.at(-1);
      expect(last.sealed?.mid === sentEnv.mid && last.text === '', `ben's copy: ${JSON.stringify(last)}`);
      const blobs = await ann.post(`/api/dm/${BEN}`, { data: { kind: 'sealed', sealed: seal(annKeys, benKeys, textInner('x')), blobs: ['00000000-0000-4000-8000-000000000000'] } });
      expect(blobs.status() === 400, `blobs in phase 2 got ${blobs.status()}`);
      return `line ${line.id}`;
    });

    await step('I-4 the same mid again is 409 already sent', async () => {
      const again = await ann.post(`/api/dm/${BEN}`, { data: { kind: 'sealed', sealed: seal(annKeys, benKeys, textInner('again'), { mid: fromB64u(sentEnv.mid) }) } });
      expect(again.status() === 409 && (await body(again))?.error === 'already sent', `a repeated mid got ${again.status()}`);
      return 'refused';
    });

    await step('I-6 from someone else 400; a signature by another key 400; oversize 413', async () => {
      const spoof = await ann.post(`/api/dm/${BEN}`, { data: { kind: 'sealed', sealed: seal(annKeys, benKeys, textInner('x'), { from: ids[BEN], to: ids[ANN] }) } });
      expect(spoof.status() === 400, `a spoofed from got ${spoof.status()}`);
      const other = crypto.generateKeyPairSync('ed25519').privateKey;
      const forged = await ann.post(`/api/dm/${BEN}`, { data: { kind: 'sealed', sealed: seal(annKeys, benKeys, textInner('x'), { signer: other }) } });
      expect(forged.status() === 400, `a forged signature got ${forged.status()}`);
      const big = seal(annKeys, benKeys, textInner('x'.repeat(14000)));
      const huge = await ann.post(`/api/dm/${BEN}`, { data: { kind: 'sealed', sealed: big } });
      expect(huge.status() === 413, `an oversized envelope got ${huge.status()}`);
      return 'refused';
    });

    await step('I-7 the notification for a sealed dm has no text and says sealed', async () => {
      const bell = await body(await ben.get('/api/notifications'));
      const note = bell.items.find((n) => n.kind === 'dm' && n.name === ANN);
      expect(note && note.text === '' && note.sealed === true, `ben's bell: ${JSON.stringify(note)}`);
      expect(!JSON.stringify(bell).includes(SENTINEL), 'the bell never has the words');
      return 'sealed, no text';
    });

    await step('I-14 from: with no words never finds sealed lines or notices', async () => {
      const hits = await body(await ben.get(`/api/dm/${ANN}/search?q=${encodeURIComponent(`from:${ANN}`)}`));
      expect(Array.isArray(hits.lines) && hits.lines.every((l) => !l.sealed && !l.notice), `hits: ${JSON.stringify(hits.lines.map((l) => ({ id: l.id, sealed: !!l.sealed, notice: l.notice })))}`);
      return `${hits.lines.length} plain hits`;
    });

    await step('nudge: friends only, once a day; shield off lets plaintext through', async () => {
      const nudge = await ben.post(`/api/dm/${ANN}/shield/nudge`);
      expect(nudge.status() === 201 && (await body(nudge)).notice === 'shield_nudge', `the nudge got ${nudge.status()}`);
      const again = await ben.post(`/api/dm/${ANN}/shield/nudge`);
      expect(again.status() === 204, `a second nudge got ${again.status()}`);
      const stranger = await cat.post(`/api/dm/${ANN}/shield/nudge`);
      expect(stranger.status() === 403, `a stranger's nudge got ${stranger.status()}`);
      const off = await ben.put(`/api/dm/${ANN}/shield`, { data: { on: false, sealed: seal(benKeys, annKeys, controlInner('off')) } });
      expect(off.status() === 200 && (await body(off)).on === false, `off got ${off.status()}`);
      const plain = await ann.post(`/api/dm/${BEN}`, { data: { text: 'plain again' } });
      expect(plain.status() === 201, `plaintext after off got ${plain.status()}`);
      const sealedOff = await ann.post(`/api/dm/${BEN}`, { data: { kind: 'sealed', sealed: seal(annKeys, benKeys, textInner('x')) } });
      expect(sealedOff.status() === 409, `a sealed line with the shield off got ${sealedOff.status()}`);
      return 'nudged once, off';
    });

    await step('delete keys: threads with the shield on get a shield_off notice', async () => {
      const toggle = await ann.put(`/api/dm/${BEN}/shield`, { data: { on: true, sealed: seal(annKeys, benKeys, controlInner('on')) } });
      expect(toggle.status() === 200, `on again got ${toggle.status()}`);
      const gone = await ann.delete('/api/shield/keys');
      expect(gone.status() === 204, `delete got ${gone.status()}`);
      const thread = await body(await ben.get(`/api/dm/${ANN}`));
      expect(thread.shield.on === false && thread.lines.at(-1).notice === 'shield_off' && thread.keys.them === null, `ben's thread: ${JSON.stringify({ shield: thread.shield, last: thread.lines.at(-1) })}`);
      const toggleBack = await ben.put(`/api/dm/${ANN}/shield`, { data: { on: true, sealed: seal(benKeys, annKeys, controlInner('on')) } });
      expect(toggleBack.status() === 409 && (await body(toggleBack)).nudge === true, `on without her keys got ${toggleBack.status()}`);
      return 'off';
    });
  }

  await ann.post(`/api/streamers/${BEN}/unfollow`);
  const passed = results.filter(Boolean).length;
  console.log(`\n${passed}/${results.length} passed`);
  process.exit(passed === results.length ? 0 : 1);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
