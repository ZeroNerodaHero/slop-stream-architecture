const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');
const BASE = (process.env.BASE_URL || 'http://localhost:5173').replace(/\/$/, '');
const UID = '00000000-0000-0000-0000-000000000001';
const KEY = { user_id: UID, name: 'billy', kid: 'k1a2b3c4d5e6f708', x25519: 'AAAA', ed25519: 'AAAA', binding_sig: 'AAAA', created_ms: 1765000000000 };
const PASSKEY = { cred_hash: 'abcdef0123456789', cred_id: 'Y3JlZA', label: 'macbook', created_at: 1765000000000, last_used_at: null, prf_salt: 'AAAA', wrapped: 'AAAA', iv: 'AAAA', kid: KEY.kid };
const LIST = fs.readFileSync(path.join(__dirname, '../frontend/node_modules/@scure/bip39/wordlists/english.js'), 'utf8').match(/\x60([a-z\n]+)\x60/)[1].trim().split('\n');
const LONG = LIST.filter((w) => w.length === Math.max(...LIST.map((x) => x.length)));
const results = [];
async function step(name, fn) {
  const t0 = Date.now();
  try {
    const info = await fn();
    results.push(true);
    console.log('PASS  ' + name.padEnd(62) + ' ' + String(Date.now() - t0).padStart(6) + ' ms  ' + (info || ''));
  } catch (e) {
    results.push(false);
    console.log('FAIL  ' + name.padEnd(62) + ' ' + String(Date.now() - t0).padStart(6) + ' ms\n      ' + e.message);
  }
}
const expect = (cond, what) => {
  if (!cond) throw new Error(what);
};
async function open(browser, viewport, mobile, size, locked) {
  const host = new URL(BASE).host;
  const context = await browser.newContext({ viewport, isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block' });
  await context.addInitScript((size) => {
    delete window.SharedWorker;
    delete window.RTCPeerConnection;
    sessionStorage.setItem('shield:sheet-auto', '00000000-0000-0000-0000-000000000001');
    if (sessionStorage.getItem('seeded')) return;
    sessionStorage.setItem('seeded', '1');
    localStorage.clear();
    localStorage.setItem('nick', JSON.stringify('billy'));
    localStorage.setItem('settings.textSize', JSON.stringify(size));
    localStorage.setItem('settings.userTab.v1', JSON.stringify('security'));
  }, size);
  await context.routeWebSocket(/.*/, () => {});
  await context.route((url) => url.host !== host, (route) => route.fulfill({ status: 404, body: '' }));
  await context.route(/^https?:\/\/[^/]+\/(api|chat|thumb|avatars?|media|u|hls|events|rt)\//, (route) => {
    const req = route.request();
    const p = new URL(req.url()).pathname;
    const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (p === '/api/me') return json({ id: UID, name: 'billy', renamed_at: null, has_password: true, held: [], oauth_verified: true });
    if (p === '/api/shield/config') return json({ enabled: { keys: true, dms: true, media: false, groups: false, unfurl: false, passkeys: true, link: false, optin: true }, allowed: true, rp_id: new URL(BASE).hostname, moderation_keys: [], limits: {} });
    if (p === '/api/shield/me') return json({ key: locked ? KEY : null, history: [], logins: 2 });
    if (p === '/api/shield/passkeys') return json({ passkeys: locked ? [PASSKEY] : [] });
    if (p === '/api/notifications') return json({ settings: {}, items: [] });
    if (p === '/api/explore') return json({ yours: [], discover: [], groups_per_owner: 3 });
    if (['/api/following', '/api/groups', '/api/search', '/api/streams', '/api/dms'].includes(p)) return json([]);
    if (req.method() !== 'GET') return json(null, 403);
    return json(null, 404);
  });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
  await page.locator('#settings').first().waitFor({ state: 'attached', timeout: 20000 });
  await page.waitForTimeout(800);
  await page.locator('#settings').first().dispatchEvent('click');
  await page.waitForSelector('#shield-settings', { state: 'visible' });
  await page.waitForTimeout(700);
  return { context, page };
}
const overflowing = (page, sel, long) =>
  page.evaluate(
    ([sel, long]) => {
      const root = document.querySelector(sel);
      const lis = [...root.querySelectorAll('ol li')].filter((l) => !l.closest('[inert]'));
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      const box = root.getBoundingClientRect();
      const bad = new Set();
      const word = (li) => li.querySelector('input') || li.lastElementChild.querySelector('span') || li.lastElementChild;
      for (let k = 0; k < long.length; k += lis.length) {
        lis.forEach((li, j) => {
          const w = word(li);
          if (w instanceof HTMLInputElement) set.call(w, long[(k + j) % long.length]);
          else w.textContent = long[(k + j) % long.length];
        });
        for (const li of lis) {
          const w = word(li);
          const cell = w instanceof HTMLInputElement ? w : li.lastElementChild;
          const text = w instanceof HTMLInputElement ? w.value : w.textContent;
          if (w.scrollWidth > w.clientWidth || cell.scrollWidth > cell.clientWidth || getComputedStyle(w).textOverflow === 'ellipsis' || li.getBoundingClientRect().right > box.right) bad.add(text);
        }
      }
      return { bad: [...bad], cols: new Set(lis.map((l) => Math.round(l.getBoundingClientRect().left))).size };
    },
    [sel, long]
  );
(async () => {
  const browser = await chromium.launch({ headless: !process.env.HEADED });
  const sizes = [
    ['desktop', { width: 1280, height: 860 }, false, 3],
    ['390px', { width: 390, height: 844 }, true, 2]
  ];
  for (const [label, viewport, mobile, cols] of sizes) {
    for (const size of [100, 125]) {
      await step('view and quick check grids fit every 8-letter word, ' + label + ', text ' + size + '%', async () => {
        const { context, page } = await open(browser, viewport, mobile, size, false);
        try {
          await page.click('#shield-setup');
          await page.waitForSelector('#shield-setup-dialog[open]');
          await page.waitForTimeout(500);
          await page.click('#shield-intro-next');
          await page.waitForSelector('#shield-kit-words');
          await page.waitForTimeout(500);
          expect(!(await page.locator('#shield-setup-dialog').innerText()).includes('write these down'), 'copy row is back');
          const view = await overflowing(page, '#shield-setup-dialog', LONG);
          expect(!view.bad.length, 'clipped in view: ' + view.bad.join(' '));
          expect(view.cols === cols, 'expected ' + cols + ' columns, got ' + view.cols);
          await page.click('#shield-wrote');
          await page.waitForTimeout(500);
          const ids = await page.$$eval('#shield-setup-dialog form input', (is) => is.map((i) => i.id));
          for (const word of LONG) {
            for (const id of ids) await page.fill('#' + id, word);
            const over = await page.$$eval('#shield-setup-dialog form input', (is) => is.filter((i) => i.scrollWidth > i.clientWidth).length);
            expect(!over, 'clipped in quick check: ' + word);
          }
          return LONG.length + ' words, ' + view.cols + ' columns';
        } finally {
          await context.close();
        }
      });
      await step('input grid fits every typed 8-letter word, ' + label + ', text ' + size + '%', async () => {
        const { context, page } = await open(browser, viewport, mobile, size, true);
        try {
          await page.click('#shield-open-unlock');
          await page.waitForSelector('#shield-unlock-sheet[open]');
          await page.waitForTimeout(700);
          await page.click('#shield-sheet-words');
          await page.waitForSelector('#shield-unlock-sheet ol input');
          await page.waitForTimeout(500);
          const ids = await page.$$eval('#shield-unlock-sheet ol input', (is) => is.map((i) => i.id));
          for (let i = 0; i < ids.length; i++) await page.fill('#' + ids[i], LONG[i]);
          const grid = await overflowing(page, '#shield-unlock-sheet', LONG);
          expect(!grid.bad.length, 'clipped in input grid: ' + grid.bad.join(' '));
          return LONG.length + ' words, ' + grid.cols + ' columns';
        } finally {
          await context.close();
        }
      });
    }
  }
  await browser.close();
  const failed = results.filter((r) => !r).length;
  console.log('\n' + (results.length - failed) + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();
