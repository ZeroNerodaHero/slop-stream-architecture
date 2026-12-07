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
const block = (id, kind, over) => ({ id, kind, span: 12, phone: 'full', fill: 'none', accent: '', paint: '', ink: '', edge: '', tint: '', from: '', to: '', font: 'geist', align: 'left', href: '', title: '', sub: '', md: '', file: 0, bg: 0, label: '', link: '', socials: false, items: [], ...over });
const BLOCKS = [
  block('h1', 'heading', { title: 'billy', sub: 'what i do' }),
  block('t1', 'text', { span: 8, md: 'about me' }),
  block('b1', 'buttons', { span: 4, items: [{ file: 0, label: 'discord', href: 'https://discord.gg/x' }] })
];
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
    if (m === 'GET' && p.endsWith(`/api/streamers/${NAME}/about-blocks`)) return json(pageOf(BLOCKS));
    if (m === 'GET' && p.endsWith('/about-blocks/draft')) return json(pageOf(BLOCKS));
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
const saved = (saves, id) => {
  const last = saves[saves.length - 1];
  return last && last.blocks.find((b) => b.id === id);
};
const focusedId = (page) => page.evaluate(() => document.activeElement && document.activeElement.id);
const pressed = (page, id) => page.getAttribute(`[data-block="${id}"] > [role=button]`, 'aria-pressed');
const caretEnd = (page, sel) =>
  page.evaluate((s) => {
    const el = document.querySelector(s);
    el.focus();
    getSelection().selectAllChildren(el);
    getSelection().collapseToEnd();
  }, sel);

(async () => {
  const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || 'chrome', headless: !process.env.HEADED });
  {
    const { context, page, saves } = await open(browser, { width: 1280, height: 800 }, false);
    await step('desktop: the heading is typed in place and autosaved', async () => {
      await page.click('#about-ink-h1-title');
      expect((await focusedId(page)) === 'about-ink-h1-title', 'no caret in the title');
      await caretEnd(page, '#about-ink-h1-title');
      await page.keyboard.type(' live');
      expect(!(await page.$('#about-copy')), 'the toolbar stays while typing');
      await page.keyboard.press('Enter');
      expect((await focusedId(page)) === 'about-ink-h1-sub', 'enter did not move to the tagline');
      await page.waitForTimeout(1400);
      const h = saved(saves, 'h1');
      expect(h && h.title === 'billy live', `saved title ${JSON.stringify(h && h.title)}`);
    });
    await step('desktop: esc leaves typing, then deselects', async () => {
      await page.keyboard.press('Escape');
      expect((await pressed(page, 'h1')) === 'true', 'the block lost selection');
      await page.keyboard.press('Escape');
      expect((await pressed(page, 'h1')) === 'false', 'the block stayed selected');
    });
    await step('desktop: the format bar bolds a selection and line shortcuts make a list', async () => {
      await page.evaluate(() => {
        const el = document.querySelector('#about-ink-t1-md');
        el.focus();
        const n = el.querySelector('p').firstChild;
        const r = document.createRange();
        r.setStart(n, 0);
        r.setEnd(n, 5);
        getSelection().removeAllRanges();
        getSelection().addRange(r);
      });
      await page.waitForSelector('#about-format-bar', { state: 'visible', timeout: 2000 });
      await page.click('#about-format-bold');
      await caretEnd(page, '#about-ink-t1-md');
      await page.keyboard.press('Enter');
      await page.keyboard.type('- one');
      await page.waitForTimeout(1400);
      const t = saved(saves, 't1');
      expect(t && t.md === '**about** me\n\n- one', `saved md ${JSON.stringify(t && t.md)}`);
    });
    await step('desktop: a selected links block edits its rows in place', async () => {
      await page.keyboard.press('Escape');
      await page.click('[data-block="b1"] > [role=button]', { position: { x: 4, y: 4 } });
      await page.click('#about-ink-b1-links-add');
      expect((await focusedId(page)) === 'about-ink-b1-links-1-label', 'the new label is not focused');
      await page.keyboard.type('twitch');
      await page.keyboard.press('Tab');
      await page.keyboard.type('https://twitch.tv/billy');
      await page.waitForTimeout(1400);
      const b = saved(saves, 'b1');
      expect(b && b.items.length === 2 && b.items[1].label === 'twitch', `saved items ${JSON.stringify(b && b.items)}`);
      expect(!(await page.$('#about-set-item-0-label')), 'the settings still list the items');
    });
    await context.close();
  }
  {
    const { context, page } = await open(browser, { width: 390, height: 844 }, true);
    await step('phone: tap selects, tap text types with the dock', async () => {
      await page.tap('[data-block="t1"] > [role=button]');
      expect((await pressed(page, 't1')) === 'true', 'tap did not select');
      expect(!(await page.$('#about-settings-sheet[open]')), 'tap opened the sheet');
      await page.tap('#about-ink-t1-md');
      expect((await focusedId(page)) === 'about-ink-t1-md', 'no caret after the second tap');
      await page.waitForSelector('#about-dock', { state: 'visible', timeout: 2000 });
      await page.tap('#about-dock-done');
      expect(!(await page.$('#about-dock')), 'done kept the dock');
      expect((await pressed(page, 't1')) === 'true', 'done dropped the selection');
    });
    await context.close();
  }
  await browser.close();
  const failed = results.filter((r) => !r).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})();
