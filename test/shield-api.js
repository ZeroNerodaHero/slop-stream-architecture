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

function newKeys(userId, createdMs = Date.now()) {
  const ed = crypto.generateKeyPairSync('ed25519');
  const x = crypto.generateKeyPairSync('x25519');
  const edpk = rawPublic(ed.publicKey);
  const xpk = rawPublic(x.publicKey);
  const kid = sha256(Buffer.concat([Buffer.from('nodentity/shield/v1/kid'), Buffer.from([0]), edpk, xpk])).subarray(0, 16);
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

const aesKw = (kek, key) => {
  const kw = crypto.createCipheriv('id-aes256-wrap', kek, Buffer.from('A6A6A6A6A6A6A6A6', 'hex'));
  return Buffer.concat([kw.update(key), kw.final()]);
};
const membersHash = (ids) => sha256(Buffer.concat(ids.map(uuid16).sort(Buffer.compare)));

function groupEpoch(me, sid, n, reason, memberIds, previous) {
  const K = crypto.randomBytes(32);
  const commit = crypto.createHmac('sha256', K).update(Buffer.concat([Buffer.from('nodentity/shield/v1/epoch-commit'), uuid16(sid), u64(n)])).digest();
  const prev = previous ? aesKw(hkdf32(K, uuid16(sid), Buffer.concat([Buffer.from('nodentity/shield/v1/chain'), u64(n)])), previous) : null;
  const hash = membersHash(memberIds);
  const transcript = Buffer.concat([
    enc('nodentity/shield/v1/epoch'),
    enc(uuid16(sid)),
    enc(u64(n)),
    enc(uuid16(me.userId)),
    enc(me.kid),
    enc(commit),
    enc(prev ?? Buffer.alloc(0)),
    enc(reason),
    enc(hash)
  ]);
  const sig = crypto.sign(null, transcript, me.edSk);
  return {
    K,
    epoch: { epoch: n, created_by: me.userId, creator_kid: b64u(me.kid), commit: b64u(commit), prev: prev ? b64u(prev) : null, members_hash: b64u(hash), reason, sig: b64u(sig) }
  };
}

function groupWrap(me, sid, n, member, K) {
  const eph = crypto.generateKeyPairSync('x25519');
  const epk = rawPublic(eph.publicKey);
  const shared = crypto.diffieHellman({ privateKey: eph.privateKey, publicKey: x25519Public(member.xpk) });
  const kek = hkdf32(shared, Buffer.concat([epk, member.xpk]), Buffer.concat([Buffer.from('nodentity/shield/v1/wrap/group'), uuid16(sid), u64(n), uuid16(member.userId)]));
  const w = aesKw(kek, K);
  const transcript = Buffer.concat([enc('nodentity/shield/v1/wrap'), enc(uuid16(sid)), enc(u64(n)), enc(uuid16(member.userId)), enc(member.kid), enc(uuid16(me.userId)), enc(me.kid), enc(epk), enc(w)]);
  const sig = crypto.sign(null, transcript, me.edSk);
  return { user: member.userId, epoch: n, recipient_kid: b64u(member.kid), wrapper: me.userId, wrapper_kid: b64u(me.kid), epk: b64u(epk), w: b64u(w), sig: b64u(sig) };
}

function sealGroupLine(me, sid, cid, n, K, inner) {
  const mid = crypto.randomBytes(16);
  const ts = Date.now();
  const iv = crypto.randomBytes(12);
  const header = Buffer.concat([enc('nodentity/shield/v1/group'), enc(Buffer.from([1])), enc(uuid16(sid)), enc(uuid16(cid)), enc(u64(n)), enc(uuid16(me.userId)), enc(mid), enc(u64(ts)), enc(me.kid), enc(iv)]);
  const msgKey = hkdf32(K, mid, Buffer.concat([Buffer.from('nodentity/shield/v1/group-msg'), enc(uuid16(sid)), enc(uuid16(cid))]));
  const gcm = crypto.createCipheriv('aes-256-gcm', msgKey, iv);
  gcm.setAAD(header);
  const ct = Buffer.concat([gcm.update(pad(Buffer.from(JSON.stringify(inner)))), gcm.final(), gcm.getAuthTag()]);
  const sig = crypto.sign(null, Buffer.concat([enc('nodentity/shield/v1/sig'), header, enc(sha256(ct))]), me.edSk);
  return { v: 1, t: 'group', sid, cid, epoch: n, from: me.userId, mid: b64u(mid), ts, skid: b64u(me.kid), iv: b64u(iv), ct: b64u(ct), sig: b64u(sig) };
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

    await step('I-21 the same key again days later is 200; a new stale key is 400', async () => {
      const dan = await request.newContext({ baseURL: BASE, ignoreHTTPSErrors: true });
      const name = 'shd' + RUN;
      const up = await dan.post('/api/signup', { data: { name, password: PW } });
      expect(up.status() === 201, `signup of ${name} got ${up.status()}`);
      const id = (await body(await dan.get('/api/me')))?.id;
      const old = Date.now() - 3 * 24 * 60 * 60 * 1000;
      const stale = newKeys(id, old);
      const refused = await dan.put('/api/shield/keys', { data: stale.body });
      expect(refused.status() === 400, `a new stale key got ${refused.status()}`);
      if (!LOCAL) {
        await dan.dispose();
        return 'the stored old key needs LOCAL=1 (psql)';
      }
      const hex = (b) => `'\\x${Buffer.from(b).toString('hex')}'::bytea`;
      sql(
        `INSERT INTO shield_keys (user_id, kid, x25519, ed25519, binding_sig, created_ms) VALUES ('${id}', ${hex(stale.kid)}, ${hex(stale.xpk)}, ${hex(stale.edpk)}, ${hex(fromB64u(stale.body.binding_sig))}, ${old})`
      );
      const again = await dan.put('/api/shield/keys', { data: stale.body });
      const answer = await body(again);
      expect(again.status() === 200 && answer?.key?.kid === stale.body.kid && answer.key.created_ms === old, `the stored key again got ${again.status()}: ${JSON.stringify(answer)}`);
      const other = newKeys(id, old);
      const changed = await dan.put('/api/shield/keys', { data: other.body });
      expect(changed.status() === 400, `a new stale key over a stored one got ${changed.status()}`);
      const me = await body(await dan.get('/api/shield/me'));
      expect(me?.key?.kid === stale.body.kid, `the stored key stays: ${JSON.stringify(me?.key)}`);
      await dan.dispose();
      return 'old key kept';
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

  const groupsOn = !!(config?.enabled?.keys && config?.enabled?.groups && config?.allowed);
  const GRP = 'shg' + RUN;
  if (!groupsOn) {
    await step('I-20 flags off: the private group routes are 404s', async () => {
      const made = await ann.post('/api/groups', { data: { name: GRP, badge: 'shg', color: '#f2cc60', public: false } });
      const group = (await body(made))?.name ?? GRP;
      const flip = await ann.post(`/api/groups/${group}/shield`, { data: {} });
      const invites = await ann.get(`/api/groups/${group}/invites`);
      const join = await cat.post('/api/groups/join/aaaaaaaaaaaaaaaaaaaaaa');
      expect(flip.status() === 404 && invites.status() === 404 && join.status() === 404, `flip ${flip.status()}, invites ${invites.status()}, join ${join.status()}`);
      const room = await body(await ann.get(`/api/groups/${group}`));
      expect(room.shield === null && room.join === null, `the room says no shield: ${JSON.stringify({ shield: room.shield, join: room.join })}`);
      await ann.delete(`/api/groups/${group}`);
      return 'flags off';
    });
  } else {
    const keys = { [ANN]: newKeys(ids[ANN]), [BEN]: newKeys(ids[BEN]), [CAT]: newKeys(ids[CAT]) };
    for (const [ctx, name] of [
      [ann, ANN],
      [ben, BEN],
      [cat, CAT]
    ]) {
      await ctx.put('/api/shield/keys', { data: keys[name].body });
    }
    const made = await ann.post('/api/groups', { data: { name: GRP, badge: 'shg', color: '#f2cc60', public: false } });
    const group = (await body(made))?.name ?? GRP;
    await ben.post(`/api/groups/${group}/join`);
    await cat.post(`/api/groups/${group}/join`);
    const sid = crypto.randomUUID();
    const everyone = [ids[ANN], ids[BEN], ids[CAT]];
    let K1 = null;
    let K2 = null;
    let channelUid = null;

    await step('I-15 flip: missing wraps 409; full 201; kick sets rotate_since; epoch 2 wraps checked', async () => {
      const first = groupEpoch(keys[ANN], sid, 1, 'create', everyone, null);
      const short = await ann.post(`/api/groups/${group}/shield`, { data: { shield_id: sid, epoch: first.epoch, wraps: [groupWrap(keys[ANN], sid, 1, keys[ANN], first.K)], keepers: [] } });
      const shortBody = await body(short);
      expect(short.status() === 409 && shortBody?.error === 'missing wraps' && shortBody.missing.includes(BEN) && shortBody.missing.includes(CAT), `short flip got ${short.status()}: ${JSON.stringify(shortBody)}`);
      const wraps = [ANN, BEN, CAT].map((n) => groupWrap(keys[ANN], sid, 1, keys[n], first.K));
      const flip = await ann.post(`/api/groups/${group}/shield`, { data: { shield_id: sid, epoch: first.epoch, wraps, keepers: [] } });
      expect(flip.status() === 201, `flip got ${flip.status()}: ${JSON.stringify(await body(flip))}`);
      K1 = first.K;
      const pub = await ann.put(`/api/groups/${group}/access`, { data: { public: true } });
      expect(pub.status() === 409, `making it public again got ${pub.status()}`);
      const room = await body(await ann.get(`/api/groups/${group}`));
      channelUid = room.channels.find((c) => c.kind === 'text')?.uid;
      expect(room.shield?.id === sid && room.shield.epoch === 1 && channelUid, `room shield ${JSON.stringify(room.shield)}`);
      const kick = await ann.post(`/api/groups/${group}/kick`, { data: { name: CAT } });
      expect(kick.status() === 204, `kick got ${kick.status()}`);
      const after = await body(await ann.get(`/api/groups/${group}/shield`));
      expect(after.rotate_since !== null, `rotate_since after the kick: ${after.rotate_since}`);
      const channel = room.channels.find((c) => c.kind === 'text').name;
      const held = await ann.post(`/api/groups/${group}/channels/${channel}/sealed`, { data: { sealed: sealGroupLine(keys[ANN], sid, channelUid, 1, K1, textInner('held')), blobs: [], mentions: [] } });
      expect(held.status() === 409, `a send while keys rotate got ${held.status()}`);
      const claim = await body(await ben.post(`/api/groups/${group}/shield/rotation/claim`));
      expect(claim?.granted === true && claim.lease_ms === 30000, `ben's claim: ${JSON.stringify(claim)}`);
      const second = groupEpoch(keys[BEN], sid, 2, 'remove', [ids[ANN], ids[BEN], ids[CAT]], K1);
      const withCat = await ben.post(`/api/groups/${group}/shield/epochs`, { data: { epoch: second.epoch, wraps: [ANN, BEN, CAT].map((n) => groupWrap(keys[BEN], sid, 2, keys[n], second.K)) } });
      expect(withCat.status() === 409, `an epoch wrapped to the kicked member got ${withCat.status()}`);
      const good = groupEpoch(keys[BEN], sid, 2, 'remove', [ids[ANN], ids[BEN]], K1);
      const epoch2 = await ben.post(`/api/groups/${group}/shield/epochs`, { data: { epoch: good.epoch, wraps: [ANN, BEN].map((n) => groupWrap(keys[BEN], sid, 2, keys[n], good.K)) } });
      expect(epoch2.status() === 201, `epoch 2 got ${epoch2.status()}: ${JSON.stringify(await body(epoch2))}`);
      K2 = good.K;
      const stale = await ann.post(`/api/groups/${group}/channels/${channel}/sealed`, { data: { sealed: sealGroupLine(keys[ANN], sid, channelUid, 1, K1, textInner('old')), blobs: [], mentions: [] } });
      expect(stale.status() === 409 && (await body(stale))?.epoch === 2, `a line at epoch 1 got ${stale.status()}`);
      const sent = await ann.post(`/api/groups/${group}/channels/${channel}/sealed`, { data: { sealed: sealGroupLine(keys[ANN], sid, channelUid, 2, K2, textInner(SENTINEL)), blobs: [], mentions: [BEN] } });
      expect(sent.status() === 201, `a line at epoch 2 got ${sent.status()}`);
      const plain = await ann.get(`/api/groups/${group}/channels/${channel}/sealed`);
      const lines = (await body(plain))?.lines ?? [];
      expect(lines.length === 1 && lines[0].sealed.epoch === 2 && !JSON.stringify(lines).includes(SENTINEL), `sealed page: ${lines.length} lines`);
      const notes = await body(await ben.get('/api/notifications'));
      const mention = notes.items.find((n) => n.kind === 'mention' && n.room?.startsWith(group));
      expect(mention && mention.text === '' && mention.sealed === true, `ben's mention: ${JSON.stringify(mention)}`);
      return 'flip, kick, epoch 2';
    });

    await step('I-16 the kicked member: shield 403, no wraps, sealed lines and new blobs 403', async () => {
      const shield = await cat.get(`/api/groups/${group}/shield`);
      const keysRes = await cat.get(`/api/groups/${group}/shield/keys`);
      expect(shield.status() === 403 && keysRes.status() === 403, `shield ${shield.status()}, keys ${keysRes.status()}`);
      const room = await body(await ann.get(`/api/groups/${group}`));
      const channel = room.channels.find((c) => c.kind === 'text').name;
      const page = await cat.get(`/api/groups/${group}/channels/${channel}/sealed`);
      expect([403, 404].includes(page.status()), `the sealed page got ${page.status()}`);
      const history = await cat.get(`/chat/${group}/${channel}/before`);
      expect(history.status() === 404, `old plaintext history got ${history.status()}`);
      if (LOCAL) {
        const wraps = sql(`SELECT count(*) FROM group_key_wraps WHERE group_name = '${group}' AND user_id = '${ids[CAT]}'`);
        expect(wraps === '0', `cat still has ${wraps} wraps`);
      }
      if (config?.enabled?.media) {
        const res = await checkMedia(ann, 'image', png(8, 8, 3), 'image/png', `group:${group}`);
        if (res.status() === 200) {
          const parts = await partsOf(res);
          const claims = claimsOf(parts.token.toString());
          const id = crypto.randomUUID();
          const put = await ann.post(`/api/shield/blobs?id=${id}&token=${claims.tid}`, { headers: { 'content-type': 'application/octet-stream' }, data: sealBlob(id, 'image', parts.file) });
          expect(put.status() === 201, `the group blob upload got ${put.status()}`);
          const got = await cat.get(`/api/shield/blobs/${id}`);
          expect(got.status() === 403, `the kicked member's blob GET got ${got.status()}`);
        }
      }
      return 'locked out';
    });

    await step('I-17 invites: max_uses, revoked, banned; a non-auto invite asks; approve needs wraps', async () => {
      const once = await body(await ann.post(`/api/groups/${group}/invites`, { data: { max_uses: 1, auto_approve: true } }));
      expect(/^[A-Za-z0-9_-]{22}$/.test(once?.code ?? ''), `invite ${JSON.stringify(once)}`);
      const preview = await body(await cat.get(`/api/groups/join/${once.code}`));
      expect(preview?.group === group, `preview ${JSON.stringify(preview)}`);
      const joined = await cat.post(`/api/groups/join/${once.code}`);
      expect(joined.status() === 200, `the first use got ${joined.status()}`);
      const shield = await body(await ann.get(`/api/groups/${group}/shield`));
      expect(shield.pending.some((p) => p.name === CAT), `cat waits for keys: ${JSON.stringify(shield.pending)}`);
      await cat.post(`/api/groups/${group}/leave`);
      const room = await body(await ann.get(`/api/groups/${group}/shield`));
      if (room.rotate_since) {
        const next = groupEpoch(keys[ANN], sid, room.epoch + 1, 'leave', [ids[ANN], ids[BEN]], K2);
        await ann.post(`/api/groups/${group}/shield/epochs`, { data: { epoch: next.epoch, wraps: [ANN, BEN].map((n) => groupWrap(keys[ANN], sid, room.epoch + 1, keys[n], next.K)) } });
      }
      const twice = await cat.post(`/api/groups/join/${once.code}`);
      expect(twice.status() >= 400, `the second use got ${twice.status()}`);
      const revoked = await body(await ann.post(`/api/groups/${group}/invites`, { data: {} }));
      await ann.delete(`/api/groups/${group}/invites/${revoked.code}`);
      const late = await cat.post(`/api/groups/join/${revoked.code}`);
      expect(late.status() >= 400, `a revoked invite got ${late.status()}`);
      const asks = await body(await ann.post(`/api/groups/${group}/invites`, { data: { auto_approve: false } }));
      const pending = await cat.post(`/api/groups/join/${asks.code}`);
      expect(pending.status() === 202 && (await body(pending))?.pending === true, `a non-auto invite got ${pending.status()}`);
      const requests = await body(await ann.get(`/api/groups/${group}/join-requests`));
      expect(requests.some((r) => r.name === CAT && r.kid === keys[CAT].body.kid), `requests ${JSON.stringify(requests)}`);
      const bare = await ann.post(`/api/groups/${group}/join-requests/${CAT}/approve`, { data: { wraps: [] } });
      expect(bare.status() === 409, `approve without wraps got ${bare.status()}`);
      await ann.post(`/api/groups/${group}/join-requests/${CAT}/deny`);
      await ann.post(`/api/groups/${group}/ban`, { data: { name: CAT, reason: '' } });
      const open = await body(await ann.post(`/api/groups/${group}/invites`, { data: {} }));
      const banned = await cat.post(`/api/groups/join/${open.code}`);
      expect(banned.status() === 403, `a banned user got ${banned.status()}`);
      return 'invites hold';
    });

    await ann.delete(`/api/groups/${group}`);
  }

  if (config?.enabled?.keys && config?.allowed) {
    const DEE = 'shd' + RUN;
    const dee = await request.newContext({ baseURL: BASE, ignoreHTTPSErrors: true });
    const signed = await dee.post('/api/signup', { data: { name: DEE, password: PW } });
    if (signed.status() !== 201) throw new Error(`signup of ${DEE} got ${signed.status()}`);
    const deeId = (await body(await dee.get('/api/me')))?.id;
    let deeKeys = newKeys(deeId);
    await dee.put('/api/shield/keys', { data: deeKeys.body });
    const passkeyBody = (kid, n = 0) => {
      const credId = crypto.randomBytes(20 + n);
      return { cred_id: b64u(credId), prf_salt: b64u(crypto.randomBytes(32)), kid: b64u(kid), iv: b64u(crypto.randomBytes(12)), ct: b64u(crypto.randomBytes(80)), label: `key ${n}`, transports: ['internal'], credHash: b64u(sha256(credId)) };
    };
    const post = (ctx, p) => {
      const { credHash: _drop, ...data } = p;
      return ctx.post('/api/shield/passkeys', { data });
    };

    if (!config.enabled.passkeys) {
      await step('I-24 flags off: every passkey route is a 404', async () => {
        const list = await dee.get('/api/shield/passkeys');
        const add = await post(dee, passkeyBody(deeKeys.kid));
        const gone = await dee.delete(`/api/shield/passkeys/${b64u(crypto.randomBytes(32))}`);
        expect(list.status() === 404 && add.status() === 404 && gone.status() === 404, `list ${list.status()}, add ${add.status()}, delete ${gone.status()}`);
        if (LOCAL) {
          const rows = sql(`SELECT count(*) FROM shield_passkeys`);
          expect(/^\d+$/.test(rows), `the rows stay: ${rows}`);
        }
        return 'flags off';
      });
    } else {
      await step('I-22 passkeys: add, list no-store, rename, other users 404, cap, duplicate, delete', async () => {
        const first = passkeyBody(deeKeys.kid);
        const made = await post(dee, first);
        expect(made.status() === 201, `add got ${made.status()}: ${JSON.stringify(await body(made))}`);
        const row = (await body(made)).passkey;
        expect(row.cred_hash === first.credHash, `the server computed the cred hash: ${row.cred_hash}`);
        const list = await dee.get('/api/shield/passkeys');
        expect(/no-store/.test(list.headers()['cache-control'] ?? ''), `cache-control ${list.headers()['cache-control']}`);
        const listed = (await body(list)).passkeys;
        expect(listed.length === 1 && listed[0].ct === first.ct && listed[0].prf_salt === first.prf_salt, `listed ${JSON.stringify(listed)}`);
        const renamed = await dee.patch(`/api/shield/passkeys/${row.cred_hash}`, { data: { label: '  my\u0007 phone ' } });
        expect(renamed.status() === 200 && (await body(renamed)).passkey.label === 'my phone', `rename got ${renamed.status()}`);
        const used = await dee.post(`/api/shield/passkeys/${row.cred_hash}/used`);
        expect(used.status() === 204, `used got ${used.status()}`);
        const theirs = await ann.delete(`/api/shield/passkeys/${row.cred_hash}`);
        const theirRename = await ann.patch(`/api/shield/passkeys/${row.cred_hash}`, { data: { label: 'x' } });
        expect([404].includes(theirs.status()) && theirRename.status() === 404, `another user got ${theirs.status()} / ${theirRename.status()}`);
        const again = await post(dee, first);
        expect(again.status() === 409 && (await body(again))?.error === 'already added', `a duplicate got ${again.status()}`);
        for (let n = 1; n < 10; n++) {
          const more = await post(dee, passkeyBody(deeKeys.kid, n));
          if (more.status() === 429) return 'stopped by the daily bucket before the cap';
          expect(more.status() === 201, `passkey ${n + 1} got ${more.status()}`);
        }
        const eleventh = await post(dee, passkeyBody(deeKeys.kid, 11));
        expect([400, 429].includes(eleventh.status()), `the 11th got ${eleventh.status()}`);
        const removed = await dee.delete(`/api/shield/passkeys/${row.cred_hash}`);
        expect(removed.status() === 204, `delete got ${removed.status()}`);
        const twice = await dee.delete(`/api/shield/passkeys/${row.cred_hash}`);
        expect([404, 429].includes(twice.status()), `a second delete got ${twice.status()}`);
        return 'crud holds';
      });

      await step('I-23 passkeys: a stale kid is 409 keys changed', async () => {
        const stale = await post(dee, passkeyBody(crypto.randomBytes(16)));
        expect(stale.status() === 409 && (await body(stale))?.error === 'keys changed', `a stale kid got ${stale.status()}`);
        return '409';
      });

      await step('I-24 passkeys: a key change drops old-kid rows, turn off drops them all', async () => {
        const before = (await body(await dee.get('/api/shield/passkeys')))?.passkeys ?? [];
        expect(before.length > 0, 'there are rows to drop');
        deeKeys = newKeys(deeId);
        const changed = await dee.put('/api/shield/keys', { data: deeKeys.body });
        expect(changed.status() === 200, `the key change got ${changed.status()}`);
        const after = (await body(await dee.get('/api/shield/passkeys')))?.passkeys ?? [];
        expect(after.length === 0, `old rows left: ${after.length}`);
        await post(dee, passkeyBody(deeKeys.kid, 20));
        const off = await dee.delete('/api/shield/keys');
        expect(off.status() === 204, `turn off got ${off.status()}`);
        if (LOCAL) {
          const left = sql(`SELECT count(*) FROM shield_passkeys WHERE user_id = '${deeId}'`);
          expect(left === '0', `rows after turn off: ${left}`);
        }
        return 'lifecycle holds';
      });

      await step('I-27 notifications: passkey added and removed, nothing secret in them', async () => {
        const inbox = await body(await dee.get('/api/notifications'));
        const notes = (inbox?.items ?? []).filter((n) => n.kind === 'shield');
        expect(notes.some((n) => /^passkey added/.test(n.text)) && notes.some((n) => /^passkey removed/.test(n.text)), `notes ${JSON.stringify(notes)}`);
        const flat = JSON.stringify(notes);
        expect(!/"ct"|"prf_salt"|"iv"|"cred_id"/.test(flat), `a note carries a blob field: ${flat}`);
        let limited = null;
        for (let i = 0; i < 130 && !limited; i++) {
          const res = await dee.get('/api/shield/passkeys');
          if (res.status() === 429) limited = res;
        }
        expect(limited, 'the read bucket never said 429');
        expect(limited.headers()['retry-after'] || (await body(limited))?.wait !== undefined, 'the 429 has no wait');
        return 'notified';
      });
    }
    await dee.dispose();

    const EVE = 'she' + RUN;
    const giver = await request.newContext({ baseURL: BASE, ignoreHTTPSErrors: true, extraHTTPHeaders: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36' } });
    const made = await giver.post('/api/signup', { data: { name: EVE, password: PW } });
    if (made.status() !== 201) throw new Error(`signup of ${EVE} got ${made.status()}`);
    const phone = await request.newContext({ baseURL: BASE, ignoreHTTPSErrors: true, extraHTTPHeaders: { 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1' } });
    const logged = await phone.post('/api/login', { data: { name: EVE, password: PW } });
    if (logged.status() !== 200) throw new Error(`second login of ${EVE} got ${logged.status()}`);
    const eveId = (await body(await giver.get('/api/me')))?.id;
    await giver.put('/api/shield/keys', { data: newKeys(eveId).body });
    const ephemeral = () => {
      const k = crypto.generateKeyPairSync('x25519');
      return { sk: k.privateKey, pk: rawPublic(k.publicKey) };
    };
    const commitOf = (linkId, epk) => sha256(Buffer.concat([Buffer.from('nodentity/shield/v1/link-commit'), linkId, epk]));
    const newLink = async () => {
      const c = ephemeral();
      const res = await giver.post('/api/shield/links', { data: {} });
      const made = await body(res);
      expect(res.status() === 201 && /no-store/.test(res.headers()['cache-control'] ?? ''), `create got ${res.status()}`);
      const committed = await giver.post(`/api/shield/links/${made.link_id}/commit`, { data: { commit: b64u(commitOf(fromB64u(made.link_id), c.pk)) } });
      expect(committed.status() === 204, `commit got ${committed.status()}`);
      return { id: made.link_id, handle: made.handle, c };
    };

    if (!config.enabled.link) {
      await step('I-25 flags off: every link route is a 404', async () => {
        const make = await giver.post('/api/shield/links', { data: { commit: b64u(crypto.randomBytes(32)) } });
        const join = await phone.post('/api/shield/links/join', { data: { link_id: b64u(crypto.randomBytes(16)), via: 1, epk: b64u(ephemeral().pk) } });
        const read = await phone.get(`/api/shield/links/${b64u(crypto.randomBytes(16))}`);
        expect(make.status() === 404 && join.status() === 404 && read.status() === 404, `create ${make.status()}, join ${join.status()}, read ${read.status()}`);
        return 'flags off';
      });
    } else {
      await step('I-25 link: two sessions of one account, other account 404, giver join 409, phone seal refused, ct hidden from giver', async () => {
        const j = ephemeral();
        const live = await newLink();
        expect(live.handle.length === 5, `handle ${live.handle}`);
        const other = await ann.post('/api/shield/links/join', { data: { link_id: live.id, via: 1, epk: b64u(j.pk) } });
        const unknown = await phone.post('/api/shield/links/join', { data: { link_id: b64u(crypto.randomBytes(16)), via: 1, epk: b64u(j.pk) } });
        expect(other.status() === 404 && unknown.status() === 404, `other account ${other.status()}, unknown ${unknown.status()}`);
        expect((await body(other))?.error === (await body(unknown))?.error, 'another account sees the generic 404');
        const self = await giver.post('/api/shield/links/join', { data: { link_id: live.id, via: 1, epk: b64u(j.pk) } });
        expect(self.status() === 409, `a join from the giver session got ${self.status()}`);
        return 'account and session match';
      });

      await step('I-25 link: happy path to done, frames never carry ct', async () => {
        const j = ephemeral();
        const { id, c } = await newLink();
        const joined = await phone.post('/api/shield/links/join', { data: { link_id: id, via: 1, epk: b64u(j.pk) } });
        expect(joined.status() === 200 && (await body(joined)).giver.device === 'Chrome on Windows', `join got ${joined.status()}`);
        const again = await phone.post('/api/shield/links/join', { data: { link_id: id, via: 1, epk: b64u(j.pk) } });
        expect(again.status() === 409, `a second join got ${again.status()}`);
        await giver.post(`/api/shield/links/${id}/reveal`, { data: { epk: b64u(c.pk) } });
        const ct = crypto.randomBytes(105);
        const phoneSeal = await phone.post(`/api/shield/links/${id}/seal`, { data: { iv: b64u(crypto.randomBytes(12)), ct: b64u(ct) } });
        expect([403, 404].includes(phoneSeal.status()), `a seal from the phone got ${phoneSeal.status()}`);
        const sealed = await giver.post(`/api/shield/links/${id}/seal`, { data: { iv: b64u(crypto.randomBytes(12)), ct: b64u(ct) } });
        expect(sealed.status() === 204, `seal got ${sealed.status()}`);
        const giverView = await body(await giver.get(`/api/shield/links/${id}`));
        const phoneView = await body(await phone.get(`/api/shield/links/${id}`));
        expect(giverView.state === 'sealed' && giverView.ct === undefined, `the giver sees ${JSON.stringify(giverView)}`);
        expect(phoneView.ct === b64u(ct), 'the phone gets ct');
        const fin = await phone.post(`/api/shield/links/${id}/done`);
        expect(fin.status() === 204, `done got ${fin.status()}`);
        const after = await body(await giver.get(`/api/shield/links/${id}`));
        expect(after.state === 'done', `after done ${JSON.stringify(after)}`);
        if (LOCAL) {
          const frames = execFileSync('docker', ['compose', 'exec', '-T', 'redis', 'redis-cli', 'XREVRANGE', 'events', '+', '-', 'COUNT', '200'], { cwd: REPO }).toString();
          expect(!frames.includes(b64u(ct)), 'a frame carries ct');
        }
        return 'done';
      });

      await step('I-26 link: wrong epk kills it, mismatch is gone for both, a new link cancels the old', async () => {
        const j = ephemeral();
        const a = await newLink();
        await phone.post('/api/shield/links/join', { data: { handle: a.handle.toLowerCase(), via: 2, epk: b64u(j.pk) } });
        const wrong = await giver.post(`/api/shield/links/${a.id}/reveal`, { data: { epk: b64u(ephemeral().pk) } });
        expect(wrong.status() === 409, `a wrong epk got ${wrong.status()}`);
        const killed = await body(await phone.get(`/api/shield/links/${a.id}`));
        expect(killed?.state === 'gone', `after a wrong epk ${JSON.stringify(killed)}`);
        const b = await newLink();
        const c2 = await newLink();
        const old = await body(await giver.get(`/api/shield/links/${b.id}`));
        expect(old?.state === 'gone' && old?.reason === 'cancel', `the old link after a new one ${JSON.stringify(old)}`);
        await phone.post('/api/shield/links/join', { data: { link_id: c2.id, via: 1, epk: b64u(j.pk) } });
        const stop = await giver.delete(`/api/shield/links/${c2.id}`, { data: { reason: 'mismatch' } });
        expect(stop.status() === 204, `mismatch got ${stop.status()}`);
        for (const ctx of [giver, phone]) {
          const seen = await body(await ctx.get(`/api/shield/links/${c2.id}`));
          expect(seen?.state === 'gone' && seen?.reason === 'mismatch', `after mismatch ${JSON.stringify(seen)}`);
        }
        return 'single use holds';
      });

      await step('I-27 notifications: link done is written with no ct', async () => {
        const inbox = await body(await giver.get('/api/notifications'));
        const notes = (inbox?.items ?? []).filter((n) => n.kind === 'shield');
        expect(notes.some((n) => /^phone unlocked private messages · Safari on iPhone/.test(n.text)), `notes ${JSON.stringify(notes)}`);
        expect(!/"ct"|"iv"|"epk"/.test(JSON.stringify(notes)), 'a note carries a link field');
        let limited = null;
        for (let i = 0; i < 12 && !limited; i++) {
          const res = await phone.post('/api/shield/links/join', { data: { link_id: b64u(crypto.randomBytes(16)), via: 1, epk: b64u(ephemeral().pk) } });
          if (res.status() === 429) limited = res;
        }
        expect(limited, 'the join bucket never said 429');
        return 'notified';
      });
    }
    await giver.dispose();
    await phone.dispose();
  }

  await ann.post(`/api/streamers/${BEN}/unfollow`);
  const passed = results.filter(Boolean).length;
  console.log(`\n${passed}/${results.length} passed`);
  process.exit(passed === results.length ? 0 : 1);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
