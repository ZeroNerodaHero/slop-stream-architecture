const { chromium } = require('playwright');
const crypto = require('crypto');
const http = require('http');
const BASE = (process.env.BASE_URL || 'http://localhost:5173').replace(/\/$/, '');
const ROOM = 'rollroom';
const ME = 'rollcat';
const TOPIC = `chat:${ROOM}`;
const W = { timeout: 15000 };
const FAKE_PORT = Number(process.env.RT_FAKE_PORT || 5199);
let serving = null;
const results = [];
async function step(name, fn) {
  const t0 = Date.now();
  try {
    const info = await fn();
    results.push(true);
    console.log(`PASS  ${name.padEnd(72)} ${String(Date.now() - t0).padStart(6)} ms  ${info || ''}`);
  } catch (e) {
    results.push(false);
    console.log(`FAIL  ${name.padEnd(72)} ${String(Date.now() - t0).padStart(6)} ms\n      ${e.message}`);
  }
}
const expect = (cond, what) => {
  if (!cond) throw new Error(what);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what, ms = 10000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await sleep(25);
  }
}

class FakeChat {
  constructor() {
    this.lines = [];
    this.seq = 0;
    this.sockets = [];
    this.down = false;
    this.holdReady = false;
    this.held = [];
  }

  line(from, text) {
    this.seq += 1;
    const line = { id: `${1700000000000 + this.seq}-0`, from, text, at: Date.now(), streamer: false, verified: true, groups: [], avatar: null };
    this.lines.push(line);
    return line;
  }

  wire(line) {
    return JSON.stringify({ type: 'message', topic: TOPIC, ...line });
  }

  live() {
    return this.sockets.filter((s) => s.open && s.ready);
  }

  say(from, text) {
    const line = this.line(from, text);
    for (const s of this.live()) if (s.topics.includes(TOPIC)) s.ws.send(this.wire(line));
    return line;
  }

  greet(s) {
    s.ready = true;
    s.ws.send(JSON.stringify({ type: 'ready', v: 1, beat: 20000 }));
    s.ws.send(JSON.stringify({ type: 'me', name: ME, presence: 'online', status: 'online' }));
  }

  attach(ws) {
    const s = { ws, open: true, ready: false, at: Date.now(), topics: [], subs: [], says: [] };
    this.sockets.push(s);
    if (this.down) {
      s.open = false;
      ws.close({ code: 1011, reason: 'down' });
      return;
    }
    ws.onClose(() => {
      s.open = false;
    });
    ws.onMessage((raw) => {
      let f;
      try {
        f = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (f.type === 'hello') {
        if (this.holdReady) this.held.push(s);
        else this.greet(s);
      } else if (f.type === 'auth') ws.send(JSON.stringify({ type: 'authed', ok: true }));
      else if (f.type === 'sub') {
        s.subs.push(f);
        s.topics = f.topics;
        ws.send(JSON.stringify({ type: 'subbed', rev: f.rev, topics: f.topics, refused: [], evicted: [] }));
        if (f.topics.includes(TOPIC)) ws.send(JSON.stringify({ type: 'count', topic: TOPIC, count: 2 }));
        for (const t of f.topics) if (t.startsWith('presence:')) ws.send(JSON.stringify({ type: 'presence', name: t.slice(9), presence: 'online' }));
        const since = f.since && f.since[TOPIC];
        if (since) for (const line of this.lines.filter((l) => cmp(l.id, since) > 0)) ws.send(this.wire(line));
      } else if (f.type === 'say') {
        s.says.push(f);
        const line = this.line(ME, f.text);
        ws.send(JSON.stringify({ type: 'ack', rid: f.rid, id: line.id }));
        for (const o of this.live()) if (o.topics.includes(TOPIC)) o.ws.send(this.wire(line));
      }
    });
  }

  release() {
    this.holdReady = false;
    for (const s of this.held.splice(0)) if (s.open) this.greet(s);
  }

  current() {
    return this.live().slice(-1)[0];
  }

  closeAll(code) {
    for (const s of this.sockets.filter((x) => x.open)) {
      s.open = false;
      s.ws.close({ code, reason: 'going away' });
    }
  }
}

function frame(op, payload) {
  const n = payload.length;
  if (n < 126) return Buffer.concat([Buffer.from([0x80 | op, n]), payload]);
  if (n < 65536) return Buffer.concat([Buffer.from([0x80 | op, 126, n >> 8, n & 255]), payload]);
  const head = Buffer.alloc(10);
  head[0] = 0x80 | op;
  head[1] = 127;
  head.writeBigUInt64BE(BigInt(n), 2);
  return Buffer.concat([head, payload]);
}

function rawSocket(sock) {
  const on = { message: [], close: [] };
  let buf = Buffer.alloc(0);
  let closed = false;
  const gone = () => {
    if (closed) return;
    closed = true;
    for (const f of on.close) f();
  };
  sock.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      if (buf.length < 2) return;
      const op = buf[0] & 15;
      let len = buf[1] & 127;
      let at = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        at = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2));
        at = 10;
      }
      const masked = (buf[1] & 128) !== 0;
      const end = at + (masked ? 4 : 0) + len;
      if (buf.length < end) return;
      const mask = masked ? buf.subarray(at, at + 4) : null;
      const data = Buffer.from(buf.subarray(end - len, end));
      if (mask) for (let i = 0; i < data.length; i++) data[i] ^= mask[i % 4];
      buf = buf.subarray(end);
      if (op === 1) for (const f of on.message) f(data.toString('utf8'));
      else if (op === 8) {
        if (!closed) sock.end(frame(8, data.subarray(0, 2)));
        gone();
      } else if (op === 9) sock.write(frame(10, data));
    }
  });
  sock.on('close', gone);
  sock.on('error', gone);
  return {
    send: (text) => {
      if (!closed) sock.write(frame(1, Buffer.from(text)));
    },
    close: ({ code }) => {
      if (closed) return;
      const b = Buffer.alloc(2);
      b.writeUInt16BE(code);
      sock.end(frame(8, b));
      gone();
    },
    onMessage: (f) => on.message.push(f),
    onClose: (f) => on.close.push(f)
  };
}

function startFakeServer() {
  const server = http.createServer((req, res) => {
    res.writeHead(req.url.startsWith('/rt/ticket') ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ticket: 't'.repeat(32) }));
  });
  server.on('upgrade', (req, sock) => {
    if (!req.url.startsWith('/rt') || !serving) return sock.destroy();
    const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    serving.attach(rawSocket(sock));
  });
  return new Promise((resolve) => {
    server.once('error', () => resolve(null));
    server.listen(FAKE_PORT, '127.0.0.1', () => resolve(server));
  });
}

function cmp(a, b) {
  const [am, as] = a.split('-').map(Number);
  const [bm, bs] = b.split('-').map(Number);
  return am === bm ? as - bs : am - bm;
}

async function rig(browser, { worker }) {
  const host = new URL(BASE).host;
  const chat = new FakeChat();
  serving = chat;
  chat.line('dog', 'first line');
  chat.line('dog', 'second line');
  const context = await browser.newContext({ viewport: { width: 1366, height: 768 } });
  await context.addInitScript((keep) => {
    if (!keep) delete window.SharedWorker;
    delete window.RTCPeerConnection;
    const seen = { presence: [], count: [], phase: [], skeleton: false };
    window.__seen = seen;
    const note = (list, v) => {
      if (v !== null && v !== undefined && list[list.length - 1] !== v) list.push(v);
    };
    setInterval(() => {
      note(seen.presence, document.querySelector('#my-presence')?.getAttribute('data-presence'));
      note(seen.count, document.querySelector('#chat-count')?.textContent?.trim());
      note(seen.phase, document.querySelector('[data-phase]')?.getAttribute('data-phase'));
      if (document.querySelector('#chat-loading')) seen.skeleton = true;
    }, 5);
  }, worker);
  await context.routeWebSocket(/.*/, () => {});
  await context.routeWebSocket(/\/rt$/, (ws) => chat.attach(ws));
  await context.route(
    (url) => url.host !== host,
    (route) => route.fulfill({ status: 404, body: '' })
  );
  await context.route(/^https?:\/\/[^/]+\/(api|chat|rt|thumb|avatars?|media|u|hls)\//, (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    const json = (status, body) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (path === '/api/me') return json(200, { id: 'u1', name: ME, renamed_at: null });
    if (path === '/rt/ticket') return json(200, { ticket: 't'.repeat(32) });
    if (path === `/chat/${ROOM}/before`) return json(200, { lines: chat.lines.slice() });
    if (path.startsWith(`/chat/${ROOM}`)) return json(200, { lines: [] });
    return json(req.method() === 'GET' ? 404 : 403, null);
  });
  const page = await context.newPage();
  await page.goto(`${BASE}/watch/${ROOM}?rt=1`, { waitUntil: 'domcontentloaded' });
  return { context, page, chat };
}

const seen = (page) => page.evaluate(() => JSON.parse(JSON.stringify(window.__seen)));
const textOf = (page) => page.evaluate(() => document.querySelector('#chat-lines')?.textContent || '');
const count = (hay, needle) => hay.split(needle).length - 1;

async function run(browser, worker) {
  const how = worker ? 'shared worker' : 'a socket in the tab';
  const { context, page, chat } = await rig(browser, { worker });
  try {
    if (worker) {
      const reached = await until(() => chat.sockets.length > 0, 'the worker socket', 8000).catch(() => false);
      if (!reached) {
        console.log(`SKIP  [${how}] the worker's /rt goes through vite's proxy: start vite with BACKEND=http://127.0.0.1:${FAKE_PORT} to cover it`);
        return;
      }
    }
    await step(`[${how}] the room opens over /rt and is live`, async () => {
      await page.waitForSelector('#chat-text', W);
      await page.waitForFunction(() => /live/.test(document.querySelector('#chat-count')?.textContent || ''), null, W);
      await page.waitForFunction(() => /second line/.test(document.querySelector('#chat-lines')?.textContent || ''), null, W);
      await page.waitForFunction(() => document.querySelector('#my-presence')?.getAttribute('data-presence') === 'online', null, W);
      expect(chat.current(), 'no live /rt socket');
      return `${chat.sockets.length} socket, presence online`;
    });

    await step(`[${how}] a 1001 close: back within 2s with since, live and online throughout`, async () => {
      chat.say('dog', 'before the roll');
      await page.waitForFunction(() => /before the roll/.test(document.querySelector('#chat-lines')?.textContent || ''), null, W);
      const last = chat.lines[chat.lines.length - 1].id;
      await page.evaluate(() => {
        window.__seen.skeleton = false;
      });
      const before = await seen(page);
      const n = chat.sockets.length;
      chat.holdReady = true;
      const t0 = Date.now();
      chat.closeAll(1001);
      chat.say('dog', 'during the roll');
      const next = await until(() => chat.sockets.length > n && chat.sockets[chat.sockets.length - 1], 'a new /rt', 2500);
      const took = Date.now() - t0;
      expect(took <= 2000, `the new /rt came after ${took}ms`);
      await page.fill('#chat-text', 'typed in the gap');
      await page.click('#chat-send');
      await sleep(150);
      expect(next.says.length === 0, 'a line went out before ready');
      chat.release();
      await until(() => next.subs.length > 0, 'a sub on the new socket', 3000);
      const sub = next.subs[0];
      expect(sub.since && sub.since[TOPIC] === last, `the sub's since is ${JSON.stringify(sub.since)}, wanted ${last}`);
      await until(() => next.says.length > 0, 'the gap line sent after ready', 3000);
      await page.waitForFunction(() => /during the roll/.test(document.querySelector('#chat-lines')?.textContent || ''), null, W);
      await page.waitForFunction(() => /typed in the gap/.test(document.querySelector('#chat-lines')?.textContent || ''), null, W);
      await sleep(400);
      expect(next.says.length === 1, `${next.says.length} says on the new socket`);
      expect(next.says[0].text === 'typed in the gap', `sent ${JSON.stringify(next.says[0])}`);
      const after = await seen(page);
      const presences = after.presence.slice(before.presence.length - 1);
      const counts = after.count.slice(before.count.length - 1);
      const phases = after.phase.slice(before.phase.length - 1);
      expect(!presences.includes('offline'), `#my-presence went ${presences.join(' > ')}`);
      expect(counts.every((c) => /live/.test(c)), `the header went ${counts.join(' > ')}`);
      expect(phases.every((p) => p === 'open'), `the chat went ${phases.join(' > ')}`);
      expect(!after.skeleton, 'the chat skeleton showed');
      return `new /rt in ${took}ms, since ${last}, header ${counts.join(' > ')}`;
    });

    await step(`[${how}] no line lost or doubled across the roll`, async () => {
      const text = await textOf(page);
      for (const l of ['first line', 'second line', 'before the roll', 'during the roll', 'typed in the gap']) expect(count(text, l) === 1, `"${l}" shows ${count(text, l)} times`);
      const draft = await page.inputValue('#chat-text').catch(() => page.textContent('#chat-text'));
      expect(!draft, `the draft still holds "${draft}"`);
    });

    await step(`[${how}] a plain close down for 5s may show closed and recovers every line`, async () => {
      chat.down = true;
      chat.closeAll(1011);
      await sleep(500);
      chat.say('dog', 'while it was down');
      await sleep(4500);
      chat.down = false;
      await page.waitForFunction(() => /while it was down/.test(document.querySelector('#chat-lines')?.textContent || ''), null, { timeout: 40000 });
      await page.waitForFunction(() => /live/.test(document.querySelector('#chat-count')?.textContent || ''), null, W);
      chat.say('dog', 'after it came back');
      await page.waitForFunction(() => /after it came back/.test(document.querySelector('#chat-lines')?.textContent || ''), null, W);
      const text = await textOf(page);
      for (const l of chat.lines.map((x) => x.text)) expect(count(text, l) === 1, `"${l}" shows ${count(text, l)} times`);
      const after = await seen(page);
      return `header went ${after.count.slice(-4).join(' > ')}`;
    });
  } finally {
    await context.close();
  }
}

(async () => {
  const fake = await startFakeServer();
  if (!fake) console.log(`note: port ${FAKE_PORT} is taken, the shared worker run can not be served`);
  const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || 'chrome', headless: process.env.HEADED !== '1' });
  try {
    await run(browser, true);
    await run(browser, false);
  } finally {
    await browser.close();
    fake?.close();
  }
  const failed = results.filter((r) => !r).length;
  console.log(failed ? `${failed} of ${results.length} failed` : `all ${results.length} passed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
