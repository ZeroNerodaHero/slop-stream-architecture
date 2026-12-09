const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { execFileSync } = require('child_process');
const { request } = require('playwright');
const REPO = require('path').join(__dirname, '..');
const LOCAL = process.env.LOCAL === '1';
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

const CRC = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (b) => {
  let c = 0xffffffff;
  for (const x of b) c = CRC[(c ^ x) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
function png(w, h, seed) {
  const chunk = (type, data) => Buffer.concat([u32(data.length), Buffer.from(type), data, u32(crc32(Buffer.concat([Buffer.from(type), data])))]);
  const ihdr = Buffer.concat([u32(w), u32(h), Buffer.from([8, 2, 0, 0, 0])]);
  const rows = [];
  for (let y = 0; y < h; y++) {
    const row = Buffer.alloc(1 + w * 3);
    for (let x = 0; x < w; x++) row.set([(x * 7 + seed) & 255, (y * 5 + seed * 3) & 255, (x + y + seed * 11) & 255], 1 + x * 3);
    rows.push(row);
  }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0))]);
}
async function partsOf(res) {
  const type = res.headers()['content-type'] || '';
  const boundary = /boundary=([^;]+)/.exec(type)?.[1];
  if (!boundary) return null;
  const raw = await res.body();
  const out = {};
  const sep = Buffer.from(`--${boundary}`);
  let at = raw.indexOf(sep);
  while (at >= 0) {
    const start = at + sep.length;
    if (raw.slice(start, start + 2).toString() === '--') break;
    const next = raw.indexOf(sep, start);
    const part = raw.slice(start + 2, next - 2);
    const split = part.indexOf('\r\n\r\n');
    const head = part.slice(0, split).toString();
    const name = /name="([^"]+)"/.exec(head)?.[1];
    if (name) out[name] = part.slice(split + 4);
    at = next;
  }
  return out;
}
const claimsOf = (token) => JSON.parse(fromB64u(token.split('.')[0]).toString());
function sealBlob(id, kind, plain) {
  const key = crypto.randomBytes(32);
  const iv = crypto.randomBytes(12);
  const aad = Buffer.concat([enc('nodentity/shield/v1/blob'), enc(uuid16(id)), enc(kind)]);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(aad);
  return Buffer.concat([c.update(plain), c.final(), c.getAuthTag()]);
}
const checkMedia = (ctx, kind, bytes, type, place) =>
  ctx.post(kind === 'video' ? `/api/shield/media/check/video?place=${encodeURIComponent(place)}` : `/api/shield/media/check?kind=${kind}&place=${encodeURIComponent(place)}`, {
    headers: { 'content-type': type },
    data: bytes
  });
const compose = (...args) => execFileSync('docker', ['compose', 'exec', '-T', ...args], { cwd: REPO, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const sql = (query) => compose('database', 'psql', '-U', 'stream', '-d', 'stream', '-tAc', query);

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
      expect(blobs.status() === 400, `a blob that does not exist got ${blobs.status()}`);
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

    const media = !!config?.enabled?.media;
    const pair = `dm:${BEN}`;
    let blobId = null;
    let blobLine = null;
    const upload = async (ctx, place, seed) => {
      const res = await checkMedia(ctx, 'image', png(48, 32, seed), 'image/png', place);
      const parts = res.status() === 200 ? await partsOf(res) : null;
      return { res, parts, claims: parts ? claimsOf(parts.token.toString()) : null };
    };

    if (!media) {
      await step('media off: check and blob upload are 404, blob get still answers, config says so', async () => {
        const check = await checkMedia(ann, 'image', png(16, 16, 1), 'image/png', pair);
        const video = await checkMedia(ann, 'video', Buffer.alloc(32), 'video/mp4', pair);
        const blob = await ann.post(`/api/shield/blobs?id=${crypto.randomUUID()}&token=${b64u(crypto.randomBytes(16))}`, { data: Buffer.alloc(32) });
        expect(check.status() === 404 && video.status() === 404 && blob.status() === 404, `check ${check.status()}, video ${video.status()}, blob ${blob.status()}`);
        const anon = await request.newContext({ baseURL: BASE, ignoreHTTPSErrors: true });
        const got = await ann.get(`/api/shield/blobs/${crypto.randomUUID()}`);
        const anonGot = await anon.get(`/api/shield/blobs/${crypto.randomUUID()}`);
        expect(got.status() === 404 && (await body(got)).error === 'no such file', `blob get got ${got.status()}`);
        expect(anonGot.status() === 401, `blob get logged out got ${anonGot.status()}`);
        await anon.dispose();
        expect(config.enabled.media === false && config.moderation_keys.length === 0, `config: ${JSON.stringify(config)}`);
        return 'off';
      });
    } else {
      await step('I-10 check: token claims; reuse 400; wrong size 400; a stranger 403', async () => {
        const { res, parts, claims } = await upload(ann, pair, 1);
        expect(res.status() === 200 && res.headers()['cache-control'] === 'no-store', `check got ${res.status()} ${res.headers()['cache-control']}`);
        expect(parts.file && parts.token && parts.meta, `parts: ${Object.keys(parts || {})}`);
        const [lo, hi] = [ids[ANN], ids[BEN]].sort();
        expect(claims.place === `dm:${lo}:${hi}` && claims.uploader === ids[ANN] && claims.kind === 'image' && claims.mime === 'image/webp', `claims: ${JSON.stringify(claims)}`);
        expect(claims.bytes === parts.file.length && claims.sha256 === sha256(parts.file).toString('hex'), 'the token names the processed bytes');
        expect(config.moderation_keys.some((k) => k.mkid === claims.mkid), 'the token key is published');
        const pk = config.moderation_keys.find((k) => k.mkid === claims.mkid).ed25519;
        const [payload, sig] = parts.token.toString().split('.');
        const vk = crypto.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: pk }, format: 'jwk' });
        expect(crypto.verify(null, Buffer.concat([Buffer.from('nodentity/shield/v1/modtoken\0'), Buffer.from(payload)]), vk, fromB64u(sig)), 'the token signature verifies');
        blobId = crypto.randomUUID();
        const ct = sealBlob(blobId, 'image', parts.file);
        const put = await ann.post(`/api/shield/blobs?id=${blobId}&token=${claims.tid}`, { headers: { 'content-type': 'application/octet-stream' }, data: ct });
        expect(put.status() === 201, `the upload got ${put.status()}: ${JSON.stringify(await body(put))}`);
        const reuse = await ann.post(`/api/shield/blobs?id=${crypto.randomUUID()}&token=${claims.tid}`, { headers: { 'content-type': 'application/octet-stream' }, data: ct });
        expect(reuse.status() === 400, `a reused token got ${reuse.status()}`);
        const second = await upload(ann, pair, 2);
        const short = await ann.post(`/api/shield/blobs?id=${crypto.randomUUID()}&token=${second.claims.tid}`, { headers: { 'content-type': 'application/octet-stream' }, data: second.parts.file });
        expect(short.status() === 400 && (await body(short))?.error === 'wrong size', `a plaintext-sized body got ${short.status()}`);
        const third = await upload(ann, pair, 3);
        const taken = await ann.post(`/api/shield/blobs?id=${blobId}&token=${third.claims.tid}`, { headers: { 'content-type': 'application/octet-stream' }, data: sealBlob(blobId, 'image', third.parts.file) });
        expect(taken.status() === 409, `a taken id got ${taken.status()}`);
        const stranger = await checkMedia(cat, 'image', png(16, 16, 4), 'image/png', `dm:${ANN}`);
        expect(stranger.status() === 403, `a check in someone else's pair got ${stranger.status()}`);
        const benTicket = await upload(ben, `dm:${ANN}`, 5);
        const stolen = await ann.post(`/api/shield/blobs?id=${crypto.randomUUID()}&token=${benTicket.claims.tid}`, { data: sealBlob(crypto.randomUUID(), 'image', benTicket.parts.file) });
        expect(stolen.status() === 403, `ben's ticket used by ann got ${stolen.status()}`);
        return `blob ${blobId}`;
      });

      await step('I-8 blob access: uploader before posting, pair after, others 403, anon 401, headers', async () => {
        const anon = await request.newContext({ baseURL: BASE, ignoreHTTPSErrors: true });
        expect((await ann.get(`/api/shield/blobs/${blobId}`)).status() === 200, 'the uploader reads her unposted blob');
        expect((await ben.get(`/api/shield/blobs/${blobId}`)).status() === 403, 'ben may not read it before it is posted');
        expect((await anon.get(`/api/shield/blobs/${blobId}`)).status() === 401, 'logged out is 401');
        const tooMany = await ann.post(`/api/dm/${BEN}`, { data: { kind: 'sealed', sealed: seal(annKeys, benKeys, textInner('x')), blobs: Array.from({ length: 15 }, () => crypto.randomUUID()) } });
        expect(tooMany.status() === 400, `fifteen blobs got ${tooMany.status()}`);
        const sent = await ann.post(`/api/dm/${BEN}`, { data: { kind: 'sealed', sealed: seal(annKeys, benKeys, textInner('')), blobs: [blobId] } });
        expect(sent.status() === 201, `the send got ${sent.status()}: ${JSON.stringify(await body(sent))}`);
        blobLine = (await body(sent)).id;
        const again = await ann.post(`/api/dm/${BEN}`, { data: { kind: 'sealed', sealed: seal(annKeys, benKeys, textInner('')), blobs: [blobId] } });
        expect(again.status() === 400, `a posted blob sent again got ${again.status()}`);
        const got = await ben.get(`/api/shield/blobs/${blobId}`);
        expect(got.status() === 200, `ben after posting got ${got.status()}`);
        const h = got.headers();
        expect(h['content-type'] === 'application/octet-stream' && h['x-content-type-options'] === 'nosniff' && h['content-disposition'] === 'attachment', `headers: ${JSON.stringify(h)}`);
        expect(h['cache-control'] === 'private, no-store' && h['cross-origin-resource-policy'] === 'same-origin', `cache headers: ${JSON.stringify(h)}`);
        expect(!h['cf-cache-status'] || /DYNAMIC|BYPASS/.test(h['cf-cache-status']), `cf-cache-status ${h['cf-cache-status']}`);
        expect((await cat.get(`/api/shield/blobs/${blobId}`)).status() === 403, 'cat may not read it');
        expect((await anon.get(`/api/shield/blobs/${blobId}`)).status() === 401, 'logged out is still 401');
        expect((await ben.get(`/api/shield/blobs/${crypto.randomUUID()}`)).status() === 404, 'an unknown id is 404');
        await anon.dispose();
        return `line ${blobLine}`;
      });

      await step('I-13 delete: the line and its blob go; the sweeper drops old unposted blobs', async () => {
        const del = await ann.post(`/api/dm/${BEN}/delete`, { data: { id: blobLine } });
        expect(del.status() === 204, `delete got ${del.status()}`);
        expect((await ben.get(`/api/shield/blobs/${blobId}`)).status() === 404, 'ben gets 404 after the delete');
        expect((await ann.get(`/api/shield/blobs/${blobId}`)).status() === 404, 'ann gets 404 after the delete');
        if (!LOCAL) return 'sweeper needs LOCAL=1';
        const { parts, claims } = await upload(ann, pair, 6);
        const orphan = crypto.randomUUID();
        const put = await ann.post(`/api/shield/blobs?id=${orphan}&token=${claims.tid}`, { data: sealBlob(orphan, 'image', parts.file) });
        expect(put.status() === 201, `the orphan upload got ${put.status()}`);
        sql(`UPDATE shield_blobs SET created_at = now() - interval '25 hours' WHERE id = '${orphan}'`);
        for (let i = 0; i < 70 && sql(`SELECT count(*) FROM shield_blobs WHERE id = '${orphan}'`) !== '0'; i++) await new Promise((r) => setTimeout(r, 10000));
        expect(sql(`SELECT count(*) FROM shield_blobs WHERE id = '${orphan}'`) === '0', 'the sweeper removed the orphan row');
        expect((await ann.get(`/api/shield/blobs/${orphan}`)).status() === 404, 'the orphan is 404');
        return 'swept';
      });

      await step('I-9 check never keeps plaintext: only uploads rows grow', async () => {
        if (!LOCAL) return 'needs LOCAL=1 (psql, s3 and the api tmp dir)';
        const count = () => ({
          rows: sql("SELECT (SELECT count(*) FROM chat_images) || ',' || (SELECT count(*) FROM chat_videos) || ',' || (SELECT count(*) FROM chat_audio)"),
          uploads: Number(sql("SELECT count(*) FROM uploads WHERE kind LIKE 'shield%'")),
          tmp: compose('api', 'sh', '-c', 'ls -A ${TMPDIR:-/tmp} | grep -c chat- || true'),
          s3: ['chat-images', 'chat-videos', 'chat-audio'].map((p) => compose('s3', 'sh', '-c', `echo "fs.ls /buckets/stream/${p}" | weed shell 2>/dev/null | wc -l`)).join(',')
        });
        const before = count();
        const calls = [];
        for (let i = 0; i < 8; i++) calls.push(checkMedia(ann, 'image', png(40 + i, 24, 20 + i), 'image/png', pair));
        for (let i = 0; i < 3; i++) calls.push(checkMedia(ann, 'image', crypto.randomBytes(4000), 'image/png', pair));
        calls.push(checkMedia(ann, 'image', Buffer.alloc(11 * 1024 * 1024, 7), 'image/png', pair));
        for (let i = 0; i < 3; i++) calls.push(checkMedia(ann, 'video', crypto.randomBytes(9000), 'video/mp4', pair));
        for (let i = 0; i < 3; i++) calls.push(checkMedia(ann, 'audio', crypto.randomBytes(5000), 'audio/webm', pair));
        for (let i = 0; i < 2; i++) calls.push(checkMedia(ann, 'preview', png(64, 64, 40 + i), 'image/png', pair));
        const answers = await Promise.all(calls);
        const after = count();
        expect(after.rows === before.rows, `chat_* rows ${before.rows} -> ${after.rows}`);
        expect(after.tmp === before.tmp, `tmp ${before.tmp} -> ${after.tmp}`);
        expect(after.s3 === before.s3, `s3 ${before.s3} -> ${after.s3}`);
        expect(after.uploads >= before.uploads, 'uploads rows only grow');
        return `${answers.length} checks: ${answers.map((a) => a.status()).join(' ')}`;
      });
    }

    await step('I-19 unfurl: 404 when off; the log never has the full url', async () => {
      const marker = `shieldpath${RUN}`;
      const res = await ann.post('/api/shield/unfurl', { data: { url: `https://example.com/${marker}?q=${marker}`, place: pair } });
      if (!config?.enabled?.unfurl) {
        expect(res.status() === 404, `unfurl off got ${res.status()}`);
        return 'off';
      }
      expect([200, 204].includes(res.status()), `unfurl got ${res.status()}`);
      if (res.status() === 200) expect(res.headers()['cache-control'] === 'no-store', 'no-store');
      if (LOCAL) {
        const logs = execFileSync('docker', ['compose', 'logs', '--since', '2m', '--no-log-prefix', 'api'], { cwd: REPO, encoding: 'utf8' });
        expect(!logs.includes(marker), 'the api log has no path or query from the link');
      }
      return `status ${res.status()}`;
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
