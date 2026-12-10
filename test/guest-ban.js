const fs = require('fs');
const path = require('path');
const { chromium, request } = require('playwright');
const BASE = process.env.BASE_URL || 'https://127.0.0.1';
const SHOTS = process.env.SHOTS || '/tmp/guest-ban-shots';
const TAG = Date.now().toString(36).slice(-5);
const ROOM = 'gban' + TAG;
const PW = 'guest ban test 9!';
const ARGS = ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--ignore-certificate-errors', '--autoplay-policy=no-user-gesture-required'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
let shot = 0;
async function step(name, fn) {
  const t0 = Date.now();
  try {
    const info = await fn();
    results.push(true);
    console.log(`PASS  ${name.padEnd(56)} ${String(Date.now() - t0).padStart(6)} ms  ${info || ''}`);
  } catch (e) {
    results.push(false);
    console.log(`FAIL  ${name.padEnd(56)} ${String(Date.now() - t0).padStart(6)} ms\n      ${e.message}`);
  }
}
async function snap(pages, what) {
  shot += 1;
  for (const [who, page] of Object.entries(pages)) {
    await page.screenshot({ path: path.join(SHOTS, `${String(shot).padStart(2, '0')}-${what}-${who}.png`) }).catch(() => undefined);
  }
}
async function joinAs(page, nick) {
  await page.waitForSelector('#chat-nick', { timeout: 10000 });
  await page.fill('#chat-nick', nick);
  await page.click('#chat-join');
  await page.waitForSelector('#chat-text', { timeout: 10000 });
  await page.waitForFunction(() => /live/.test(document.querySelector('#chat-count').textContent), null, { timeout: 10000 });
}
async function say(page, text) {
  await page.fill('#chat-text', text);
  await page.click('#chat-send');
}
async function noticed(page, words) {
  await page.waitForFunction((w) => (document.querySelector('#chat-status')?.textContent || '').includes(w), words, { timeout: 10000 });
  return (await page.textContent('#chat-status')).trim();
}
async function lineOf(page, text) {
  const row = page.locator('#chat-lines [data-id]', { hasText: text }).last();
  await row.waitFor({ timeout: 10000 });
  return row;
}
async function modFromLine(page, text, what) {
  const row = await lineOf(page, text);
  await row.hover();
  await row.locator(`[data-line-action="mod-${what}"]`).click();
  await page.click(`#chat-mod-${what}-yes`);
}
async function openBanList(page) {
  await page.click('#tab-mod');
  await page.click('#mod-lists-tab-banned');
  await page.waitForSelector('#mod-bans, #mod-bans-none', { timeout: 10000 });
}
async function liftFromList(page, kinds, guest) {
  await openBanList(page);
  const row = page.locator(kinds.map((k) => `#mod-bans li[data-guest="${guest}"][data-kind="${k}"]`).join(', '));
  await row.first().waitFor({ timeout: 10000 });
  const label = ((await row.first().textContent()) || '').trim();
  if (!/guest/.test(label)) throw new Error(`the row has no guest label: "${label}"`);
  await row.first().locator('button').click();
  await page.click('#mod-lift-yes');
  await row.first().waitFor({ state: 'detached', timeout: 10000 });
  await page.click('#tab-chat', { timeout: 1000 }).catch(() => undefined);
  return label;
}
async function standingSays(page, words) {
  await page.waitForFunction((w) => (document.querySelector('#chat-standing')?.textContent || '').includes(w), words, { timeout: 10000 });
  return (await page.textContent('#chat-standing')).trim();
}
const reasonOf = async (page, words) => {
  await page.waitForFunction((w) => document.querySelector('#chat-state-icon')?.getAttribute('aria-label') === w, words, { timeout: 10000 });
  return page.getAttribute('#chat-state-icon', 'aria-label');
};
const composerOff = (page) => page.$eval('#chat-text', (el) => el.getAttribute('aria-disabled') === 'true').catch(() => false);
const unblocked = (page) => page.waitForFunction(() => document.querySelector('#chat-text')?.closest('[data-state]')?.getAttribute('data-state') === 'ready', null, { timeout: 10000 });
const leftOf = (page) => page.$eval('#chat-standing', (el) => Number(el.getAttribute('data-left')));
const guestIdOf = async (page) => ((await page.evaluate(() => localStorage.getItem('guest'))) || '').split('.')[0];

(async () => {
  fs.mkdirSync(SHOTS, { recursive: true });
  const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || 'chrome', headless: !process.env.HEADED, args: ARGS });
  const fresh = async () => (await browser.newContext({ ignoreHTTPSErrors: true, permissions: ['camera', 'microphone'] })).newPage();

  const s = await fresh();
  const g = await fresh();
  const pages = { streamer: s, guest: g };
  const first = `guest${TAG}`;

  await step('a streamer and a guest open the stream\'s chat', async () => {
    const res = await s.request.post(`${BASE}/api/signup`, { data: { name: ROOM, password: PW } });
    if (res.status() !== 201) throw new Error(`signup ${res.status()}`);
    await s.goto(`${BASE}/watch/${ROOM}`, { waitUntil: 'domcontentloaded' });
    await g.goto(`${BASE}/watch/${ROOM}`, { waitUntil: 'domcontentloaded' });
    await s.waitForSelector('#chat-text', { timeout: 15000 });
    await joinAs(g, first);
    await snap(pages, 'joined');
    return `${ROOM}, guest ${first}`;
  });

  await step('the guest posts a line and is handed a guest token', async () => {
    await say(g, 'hello from a guest');
    await lineOf(s, 'hello from a guest');
    const token = await g.evaluate(() => localStorage.getItem('guest'));
    if (!token || !/^[\w-]{22}\.[\w-]+$/.test(token)) throw new Error(`token "${token}"`);
    await snap(pages, 'guest-line');
    return `token ${token.slice(0, 8)}…`;
  });

  const shot = (file, page) => page.screenshot({ path: path.join(SHOTS, file) }).catch(() => undefined);
  let guestId = '';

  await step('a timeout from the line replaces the guest\'s composer live, with a ticking countdown', async () => {
    guestId = await guestIdOf(g);
    await modFromLine(s, 'hello from a guest', 'timeout');
    await noticed(s, `${first} timed out 10m`);
    await standingSays(g, 'timed out');
    if (!(await composerOff(g))) throw new Error('the composer is not blocked');
    const res = await s.request.post(`${BASE}/api/streams/${ROOM}/timeouts`, { data: { guest: guestId, seconds: 600, reason: 'calm down please' } });
    if (res.status() !== 204) throw new Error(`timeout with a reason ${res.status()}`);
    const words = await reasonOf(g, 'calm down please');
    const a = await leftOf(g);
    await sleep(2500);
    const b = await leftOf(g);
    if (!(a > 0 && b < a)) throw new Error(`the countdown did not tick: ${a} then ${b}`);
    await shot('timeout-countdown.png', g);
    return `"${words.replace(/\s+/g, ' ')}", ${a}s then ${b}s`;
  });

  await step('end timeout from the ban list, through the confirm: the composer comes back live', async () => {
    const label = await liftFromList(s, ['timeout'], guestId);
    await g.waitForSelector('#chat-text', { timeout: 10000 });
    await g.waitForSelector('#chat-standing', { state: 'detached', timeout: 10000 });
    await snap(pages, 'timeout-ended');
    return `"${label.replace(/\s+/g, ' ')}"`;
  });

  await step('a ban from the line shows "you\'re banned from this chat" live, and after a reload', async () => {
    await modFromLine(s, 'hello from a guest', 'ban');
    await noticed(s, `${first} banned`);
    const words = await standingSays(g, "you're banned from this chat");
    await shot('banned.png', g);
    const token = await g.evaluate(() => localStorage.getItem('guest'));
    await g.evaluate((n) => localStorage.setItem('nick', JSON.stringify(n)), `${first}b`);
    await g.reload({ waitUntil: 'domcontentloaded' });
    await standingSays(g, "you're banned from this chat");
    const kept = await g.evaluate(() => localStorage.getItem('guest'));
    if (kept !== token) throw new Error('the guest token changed over a reload');
    return `"${words}" (live, and with the same guest id after a reload)`;
  });

  await step('cleared storage and a new nick: still banned (the ip hash)', async () => {
    const before = await g.evaluate(() => localStorage.getItem('guest'));
    await g.evaluate(() => localStorage.clear());
    await g.reload({ waitUntil: 'domcontentloaded' });
    await g.waitForSelector('#chat-nick', { timeout: 10000 });
    await g.fill('#chat-nick', `${first}c`);
    await g.click('#chat-join');
    const words = await standingSays(g, "you're banned from this chat");
    const after = await g.evaluate(() => localStorage.getItem('guest'));
    if (!after || after === before) throw new Error(`the guest id did not change: ${after}`);
    await snap(pages, 'banned-by-ip');
    return `"${words}" with a new guest id`;
  });

  const helper = await request.newContext({ baseURL: BASE, ignoreHTTPSErrors: true });
  const badName = `gbb${TAG}`;
  const slowName = `gbt${TAG}`;
  await step('the ban list: an account ban, a guest ip ban and a timeout, with by, when and time left', async () => {
    for (const name of [badName, slowName]) {
      const made = await helper.post('/api/signup', { data: { name, password: PW } });
      if (made.status() !== 201) throw new Error(`signup ${name} ${made.status()}`);
      await helper.post('/api/logout');
    }
    const ban = await s.request.post(`${BASE}/api/streams/${ROOM}/bans`, { data: { name: badName, reason: 'spam' } });
    const time = await s.request.post(`${BASE}/api/streams/${ROOM}/timeouts`, { data: { name: slowName, seconds: 3600, reason: 'cool off' } });
    if (ban.status() !== 204 || time.status() !== 204) throw new Error(`ban ${ban.status()}, timeout ${time.status()}`);
    await openBanList(s);
    await s.waitForSelector(`#mod-bans li[data-kind="ban"]:has-text("${badName}")`, { timeout: 10000 });
    await s.waitForSelector(`#mod-bans li[data-kind="timeout"]:has-text("${slowName}")`, { timeout: 10000 });
    const ip = s.locator(`#mod-bans li[data-kind="ip ban"][data-guest="${guestId}"]`);
    await ip.waitFor({ timeout: 10000 });
    const ipText = ((await ip.textContent()) || '').replace(/\s+/g, ' ');
    const timedText = ((await s.locator('#mod-bans li[data-kind="timeout"]', { hasText: slowName }).textContent()) || '').replace(/\s+/g, ' ');
    if (!/guest/.test(ipText) || !/ip ban/.test(ipText) || !new RegExp(`by ${ROOM}`).test(ipText)) throw new Error(`ip ban row "${ipText}"`);
    if (!/cool off/.test(timedText) || !/end timeout/.test(timedText)) throw new Error(`timeout row "${timedText}"`);
    const accountText = ((await s.locator('#mod-bans li[data-kind="ban"]', { hasText: badName }).textContent()) || '').replace(/\s+/g, ' ');
    if (!/until lifted/.test(accountText) || !/unban/.test(accountText)) throw new Error(`ban row "${accountText}"`);
    await shot('ban-list.png', s);
    return `${await s.locator('#mod-bans li').count()} rows`;
  });

  await step('unban the guest from the list, through the confirm: the composer comes back live', async () => {
    const label = await liftFromList(s, ['ip ban', 'ban'], guestId);
    await g.waitForSelector('#chat-standing', { state: 'detached', timeout: 10000 });
    await g.waitForSelector('#chat-text', { timeout: 10000 });
    await shot('after-unban.png', g);
    await s.click('#tab-mod');
    await s.click('#mod-log-filters [data-filter="bans"]', { timeout: 1000 }).catch(() => undefined);
    await s.waitForFunction(() => [...document.querySelectorAll('#mod-log [data-action], #mod-log-rows [data-action]')].some((r) => /guest/.test(r.textContent)), null, { timeout: 10000 });
    await s.click('#tab-chat', { timeout: 1000 }).catch(() => undefined);
    await say(g, 'back again');
    await lineOf(s, 'back again');
    await snap(pages, 'posting-again');
    return `lifted "${label.replace(/\s+/g, ' ')}", the line arrived`;
  });

  const setMode = async (mode, words) => {
    await s.click('#tab-mod');
    await s.click(`#mod-chat-mode-pick-${mode}`);
    await s.waitForFunction((w) => (document.querySelector('#mod-status')?.textContent || '').includes(w), words, { timeout: 10000 });
    await s.waitForSelector(`#mod-chat-mode-pick-${mode}[aria-checked="true"]`, { timeout: 10000 });
  };
  const blocked = async (page, words) => {
    await page.waitForFunction((w) => (document.querySelector('#chat-status')?.textContent || '').includes(w), words, { timeout: 10000 });
    if (!(await composerOff(page))) throw new Error('the composer is not disabled');
    return (await page.textContent('#chat-status')).trim();
  };
  const rawSay = (page, nick, text) =>
    page.evaluate(
      ({ room, nick, text }) =>
        new Promise((resolve) => {
          const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/chat/${room}`);
          ws.onopen = () => ws.send(JSON.stringify({ type: 'hello', nick }));
          ws.onmessage = (e) => {
            const msg = JSON.parse(e.data);
            if (msg.type === 'ready') ws.send(JSON.stringify({ type: 'say', text }));
            if (msg.type === 'error' || (msg.type === 'message' && msg.text === text)) {
              ws.close();
              resolve(msg);
            }
          };
          setTimeout(() => resolve({ type: 'timeout' }), 8000);
        }),
      { room: ROOM, nick, text }
    );

  await step('accounts only: the guest\'s composer is blocked live, a send is refused', async () => {
    await setMode('accounts', 'accounts only');
    await snap({ streamer: s }, 'mode-accounts-set');
    const words = await blocked(g, 'log in to chat');
    const raw = await rawSay(g, `${first}r`, 'sneaking in');
    if (raw.error !== 'chat is accounts only · log in') throw new Error(`the socket got ${JSON.stringify(raw)}`);
    await snap({ guest: g }, 'mode-accounts-guest');
    return `"${words}", the socket is refused`;
  });

  const fan = await fresh();
  const fanName = `gbf${TAG}`;
  await step('followers only: a logged-in stranger is blocked until they follow', async () => {
    await setMode('followers', 'followers only');
    await snap({ streamer: s }, 'mode-followers-set');
    const res = await fan.request.post(`${BASE}/api/signup`, { data: { name: fanName, password: PW } });
    if (res.status() !== 201) throw new Error(`signup ${res.status()}`);
    await fan.goto(`${BASE}/watch/${ROOM}`, { waitUntil: 'domcontentloaded' });
    await fan.waitForSelector('#chat-text', { timeout: 15000 });
    const words = await blocked(fan, 'follow to chat');
    await blocked(g, 'log in to chat');
    await snap({ follower: fan, guest: g }, 'mode-followers-blocked');
    await fan.click('#follow');
    await unblocked(fan);
    await say(fan, 'a follower talks');
    await lineOf(s, 'a follower talks');
    await snap({ follower: fan }, 'mode-followers-followed');
    return `"${words}", then following lets them talk`;
  });

  await step('back to everyone: the guest can post again', async () => {
    await setMode('everyone', 'everyone');
    await unblocked(g);
    await g.evaluate((n) => localStorage.setItem('nick', JSON.stringify(n)), `${first}d`);
    await g.reload({ waitUntil: 'domcontentloaded' });
    await g.waitForSelector('#chat-text', { timeout: 15000 });
    await say(g, 'everyone again');
    await lineOf(s, 'everyone again');
    await snap(pages, 'mode-everyone');
    return 'unblocked live, the line arrived';
  });

  await browser.close();
  const failed = results.filter((r) => !r).length;
  console.log(`\n${failed ? 'FAIL' : 'PASS'}  ${results.length - failed}/${results.length}  screenshots in ${SHOTS}`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
