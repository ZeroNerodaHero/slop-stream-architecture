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
const pageOf = (blocks, cols = 16) => ({ blocks, cols, followers: 0, streams: 0, joined: '2026-01-02T00:00:00Z', avatar: null, socials: { layout: 'row', size: 'medium', links: [] }, changed: false });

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
      return json({ ...pageOf(body.blocks || [], body.cols || 16), changed: true });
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
const kinds = (page) => page.$$eval('#about-editor [data-block]', (all) => all.map((b) => b.dataset.kind));
const center = async (page, sel) => {
  const b = await page.locator(sel).first().boundingBox();
  return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
};
const cellBox = (page, col, row) =>
  page.$eval(
    '#about-canvas',
    (g, [c, r]) => {
      const box = g.getBoundingClientRect();
      const style = getComputedStyle(g);
      const cols = style.gridTemplateColumns.split(' ').length;
      const gap = parseFloat(style.columnGap) || 0;
      const cell = (box.width - (cols - 1) * gap) / cols;
      const pitch = cell + gap;
      return { x: box.left + (c - 1) * pitch, y: box.top + (r - 1) * pitch, width: cell, height: cell };
    },
    [col, row]
  );

(async () => {
  const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || 'chrome', headless: !process.env.HEADED });
  for (const [label, viewport, mobile] of [
    ['desktop', { width: 1366, height: 1600 }, false],
    ['narrow', { width: 700, height: 1600 }, false]
  ]) {
    const { context, page, saves } = await open(browser, viewport, mobile);
    await step(`${label}: an empty page is a grid of cells to click`, async () => {
      expect((await kinds(page)).length === 0, 'the draft is not empty');
      expect((await page.$$('[data-cell]')).length === 1, 'not one cell cursor');
      expect((await page.$$('#about-canvas button')).length < 10, 'a button per empty cell');
      expect(await page.$('#about-marks'), 'no marker layer');
      const rows = await page.$eval('#about-canvas', (g) => getComputedStyle(g).gridTemplateRows.split(' ').length);
      expect(rows === 48, `not 48 rows: ${rows}`);
      const cell = await cellBox(page, 3, 2);
      await page.mouse.move(cell.x + cell.width / 2, cell.y + cell.height / 2);
      await page.waitForFunction(() => document.getElementById('about-hover')?.dataset.cell === '3:2', null, { timeout: 2000 });
      await page.mouse.click(cell.x + cell.width / 2, cell.y + cell.height / 2);
      await page.click('#about-pick-heading');
      await page.waitForSelector('#about-editor [data-block]', { timeout: 3000 });
      const now = await kinds(page);
      expect(now.length === 1 && now[0] === 'heading', `blocks after the pick: ${JSON.stringify(now)}`);
      return now.join(' ');
    });
    await step(`${label}: the grip moves a block into a spare row`, async () => {
      const id = await page.$eval('#about-editor [data-block]', (el) => el.dataset.block);
      await page.$eval(`[data-block="${id}"]`, (el) => el.scrollIntoView({ block: 'start' }));
      await page.waitForTimeout(100);
      const grip = await center(page, `#about-grip-${id}`);
      const to = await cellBox(page, 1, 12);
      const from = await page.locator(`[data-block="${id}"]`).boundingBox();
      await page.mouse.move(grip.x, grip.y);
      await page.mouse.down();
      await page.mouse.move(grip.x + 10, grip.y + 10, { steps: 3 });
      await page.mouse.move(grip.x + to.x - from.x, grip.y + to.y - from.y, { steps: 10 });
      await page.mouse.up();
      await page.waitForTimeout(1200);
      const last = saves[saves.length - 1];
      const b = last && last.blocks[0];
      expect(b && b.row === 12 && b.col === 1, `the draft saved ${JSON.stringify(b && [b.col, b.row, b.w, b.h])}`);
      return `${b.col},${b.row} ${b.w}x${b.h}`;
    });
    await step(`${label}: the cell cursor walks empty cells and opens the picker`, async () => {
      await page.focus('#about-cell-cursor');
      const from = await page.$eval('#about-cell-cursor', (el) => el.dataset.cell);
      expect(from === '1:1', `the cursor starts at ${from}`);
      await page.keyboard.press('ArrowRight');
      const now = await page.$eval('#about-cell-cursor', (el) => [el.dataset.cell, document.activeElement === el]);
      expect(now[0] === '2:1' && now[1], `after a step: ${JSON.stringify(now)}`);
      await page.keyboard.press('Enter');
      await page.waitForSelector('#about-cell-picker', { timeout: 2000 });
      await page.keyboard.press('Escape');
      await page.waitForSelector('#about-cell-picker', { state: 'detached', timeout: 2000 });
      const back = await page.evaluate(() => document.activeElement?.getAttribute('data-cell'));
      expect(back === '2:1', `focus went back to ${back}`);
      return back;
    });
    await context.close();
  }
  await browser.close();
  const failed = results.filter((r) => !r).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})();
