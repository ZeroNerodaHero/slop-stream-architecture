const { chromium } = require('playwright');
const BASE = (process.env.BASE_URL || 'http://localhost:5173').replace(/\/$/, '');
const NAME = 'billy';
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
const pageOf = (blocks) => ({ blocks, followers: 0, streams: 0, joined: '2026-01-02T00:00:00Z', avatar: null, socials: { layout: 'row', size: 'medium', links: [] }, changed: false });

async function open(browser, viewport, mobile) {
  const host = new URL(BASE).host;
  const context = await browser.newContext({ viewport, isMobile: mobile, hasTouch: mobile });
  await context.addInitScript((name) => {
    delete window.SharedWorker;
    delete window.RTCPeerConnection;
    localStorage.setItem('nick', JSON.stringify(name));
  }, NAME);
  await context.routeWebSocket(/.*/, () => {});
  await context.route(
    (url) => url.host !== host,
    (route) => route.fulfill({ status: 404, body: '' })
  );
  const saves = [];
  await context.route(/^https?:\/\/[^/]+\/(api|chat|thumb|avatars?|media|u|hls|events)\//, (route) => {
    const req = route.request();
    const p = new URL(req.url()).pathname;
    const m = req.method();
    const json = (body) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    if (m === 'GET' && p.endsWith(`/api/streamers/${NAME}/about-blocks`)) return json(pageOf([]));
    if (m === 'GET' && p.endsWith('/about-blocks/draft')) return json(pageOf([]));
    if (m === 'PUT' && p.endsWith('/about-blocks')) {
      const body = req.postDataJSON();
      saves.push(body);
      return json({ ...pageOf(body.blocks || []), changed: true });
    }
    return route.fulfill({ status: m === 'GET' ? 404 : 403, contentType: 'application/json', body: 'null' });
  });
  const page = await context.newPage();
  await page.goto(`${BASE}/watch/${NAME}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[role="tab"]', { timeout: 20000 });
  if (!(await page.$('#about-edit'))) await page.click('[role="tab"]:has-text("about")');
  await page.waitForSelector('#about-edit', { timeout: 10000 });
  await page.click('#about-edit');
  await page.waitForSelector('#about-editor', { timeout: 10000 });
  return { context, page, saves };
}
const EMPTY = '#about-empty';
async function drop(page, from, to) {
  const a = await page.locator(from).boundingBox();
  const b = await page.locator(to).first().boundingBox();
  await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
  await page.mouse.down();
  await page.mouse.move(a.x + a.width / 2 + 12, a.y + a.height / 2 + 6, { steps: 4 });
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 10 });
  await page.mouse.up();
}
const kinds = (page) => page.$$eval('#about-editor [data-block]', (all) => all.map((b) => b.dataset.kind));

(async () => {
  const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || 'chrome', headless: !process.env.HEADED });
  for (const [label, viewport, mobile] of [
    ['desktop', { width: 1366, height: 900 }, false],
    ['narrow', { width: 700, height: 900 }, false]
  ]) {
    const { context, page, saves } = await open(browser, viewport, mobile);
    await step(`${label}: an empty about takes a dragged block with no click first`, async () => {
      expect((await kinds(page)).length === 0, 'the draft is not empty');
      await drop(page, '#about-add-heading', EMPTY);
      await page.waitForSelector('#about-editor [data-block]', { timeout: 3000 }).catch(() => {});
      const now = await kinds(page);
      expect(now.length === 1 && now[0] === 'heading', `blocks after the drop: ${JSON.stringify(now)}`);
      return now.join(' ');
    });
    await step(`${label}: dragging still works once there is a block`, async () => {
      await drop(page, '#about-add-text', '#about-editor [data-block]');
      await page.waitForTimeout(300);
      const now = await kinds(page);
      expect(now.length === 2 && now.includes('text'), `blocks after the second drop: ${JSON.stringify(now)}`);
      await page.waitForTimeout(1200);
      const last = saves[saves.length - 1];
      expect(last && last.blocks.length === 2, `the draft saved ${JSON.stringify(last && last.blocks.length)} blocks`);
      return now.join(' ');
    });
    await context.close();
  }
  await browser.close();
  const failed = results.filter((r) => !r).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})();
