const { chromium } = require('playwright');
const BASE = (process.env.BASE_URL || 'http://localhost:5173').replace(/\/$/, '');
const NAME = 'billy';
const T0 = Date.UTC(2026, 11, 7, 9, 0, 0);
const results = [];
async function step(name, fn) {
  const t0 = Date.now();
  try {
    const info = await fn();
    results.push(true);
    console.log(`PASS  ${name.padEnd(64)} ${String(Date.now() - t0).padStart(6)} ms  ${info || ''}`);
  } catch (e) {
    results.push(false);
    console.log(`FAIL  ${name.padEnd(64)} ${String(Date.now() - t0).padStart(6)} ms\n      ${e.message}`);
  }
}
const expect = (cond, what) => {
  if (!cond) throw new Error(what);
};

async function open(browser, view, mobile) {
  const host = new URL(BASE).host;
  const context = await browser.newContext(mobile ? { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : { viewport: { width: 1280, height: 800 } });
  await context.addInitScript((view) => {
    delete window.SharedWorker;
    delete window.RTCPeerConnection;
    localStorage.setItem('nick', JSON.stringify('tester'));
    localStorage.setItem('settings.chatStyle', JSON.stringify(view));
    localStorage.setItem('settings.theme', JSON.stringify({ kind: 'preset', name: 'dark' }));
  }, view);
  await context.routeWebSocket(/.*/, () => {});
  await context.route(
    (url) => url.host !== host,
    (route) => route.fulfill({ status: 404, body: '' })
  );
  await context.route(/^https?:\/\/[^/]+\/(api|chat|thumb|avatars?|media|u|hls|events)\//, (route) =>
    route.fulfill({ status: route.request().method() === 'GET' ? 404 : 403, contentType: 'application/json', body: 'null' })
  );
  const page = await context.newPage();
  await page.goto(`${BASE}/watch/${NAME}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#chat-lines', { timeout: 30000, state: 'attached' });
  await page.waitForTimeout(800);
  if (mobile) {
    const tab = page.locator('[aria-controls="panel-chat"]');
    if (await tab.count()) await tab.first().tap();
  }
  await page.evaluate(
    async ([name, t0]) => {
      const { store } = await import('/src/infra/store.ts');
      const w = await import('/src/infra/atoms/watch-state.ts');
      store.set(w.watchWelcomeAtom, { on: true, message: 'welcome in' });
      const m = await import('/src/infra/atoms/chat-atoms.ts');
      const room = m.chatRoomFor(name);
      const words = ['that turn was clean', 'lol', 'gg', 'what car is that', 'the rev match tho', 'first time here hi', 'pog', 'a longer line that wraps onto a second row in a narrow chat panel for sure'];
      let k = 0;
      window.__add = (n) => {
        for (let i = 0; i < n; i++, k++) room.appendLine({ id: `j${k}`, from: `viewer${(k >> 1) % 5}`, text: `${words[k % 8]} ${k}`, streamer: false, verified: false, groups: [], avatar: k % 3 ? null : 1000 + k, at: t0 + k * 1000, images: [] });
      };
      window.__add(60);
    },
    [NAME, T0]
  );
  await page.waitForTimeout(1500);
  await page.evaluate(() => {
    const list = document.querySelector('#chat-lines [data-virtuoso-scroller]');
    const rec = { frames: [], anchor: null };
    window.__rec = rec;
    const kick = document.createElement('div');
    kick.style.cssText = 'position:fixed;left:-50px;top:0;width:1px;height:1px;visibility:hidden;pointer-events:none';
    let deep = kick;
    for (let i = 0; i < 120; i++) deep = deep.appendChild(document.createElement('div'));
    deep.style.cssText = 'width:1px;height:1px';
    document.body.appendChild(kick);
    let flip = false;
    new ResizeObserver(() => {
      deep.style.width = flip ? '2px' : '1px';
    }).observe(kick);
    let first = true;
    new ResizeObserver(() => {
      if (first) {
        first = false;
        return;
      }
      const top = list.getBoundingClientRect().top;
      const row = rec.anchor ? list.querySelector(`[data-id="${rec.anchor}"]`) : null;
      rec.frames.push({ top: list.scrollTop, gap: list.scrollHeight - list.scrollTop - list.clientHeight, row: row ? row.getBoundingClientRect().top - top : null });
    }).observe(deep);
    const tick = () => {
      flip = !flip;
      kick.style.width = flip ? '2px' : '1px';
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  return { context, page };
}

const mark = (page, pick) =>
  page.evaluate((pick) => {
    const list = document.querySelector('#chat-lines [data-virtuoso-scroller]');
    const top = list.getBoundingClientRect().top;
    const rows = [...list.querySelectorAll('[data-id]')];
    const row = pick === 'last' ? rows[rows.length - 1] : rows.find((r) => r.getBoundingClientRect().top - top > 20);
    window.__rec.anchor = row ? row.getAttribute('data-id') : null;
    window.__rec.frames = [];
  }, pick);
const frames = (page) => page.evaluate(() => window.__rec.frames.slice());
const spread = (xs) => (xs.length ? Math.max(...xs) - Math.min(...xs) : 0);

(async () => {
  const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || 'chrome', headless: !process.env.HEADED });
  for (const view of ['blocks', 'bubbles', 'log']) {
    for (const [label, mobile] of [
      ['desktop', false],
      ['phone', true]
    ]) {
      const { context, page } = await open(browser, view, mobile);
      await step(`${view} ${label}: typing one line never moves the chat`, async () => {
        await page.click('#chat-text');
        await page.waitForTimeout(300);
        await mark(page, 'last');
        for (const ch of 'hello there chat') {
          await page.keyboard.type(ch);
          await page.waitForTimeout(90);
        }
        await page.keyboard.press('Backspace');
        await page.waitForTimeout(200);
        const f = await frames(page);
        const rows = f.map((x) => x.row).filter((x) => x !== null);
        const moved = spread(rows);
        const scrolled = spread(f.map((x) => x.top));
        const gap = Math.max(...f.map((x) => x.gap));
        expect(rows.length > 20, `only ${rows.length} frames saw the last row`);
        expect(moved < 0.5 && scrolled < 0.5 && gap <= 1, `row moved ${moved}px, scrollTop moved ${scrolled}px, max gap ${gap}px over ${f.length} frames`);
        return `${f.length} frames`;
      });
      await step(`${view} ${label}: new lines stick to the bottom with no bounce`, async () => {
        await page.evaluate(() => {
          const list = document.querySelector('#chat-lines [data-virtuoso-scroller]');
          list.scrollTop = list.scrollHeight;
        });
        await page.waitForTimeout(300);
        await mark(page, 'last');
        await page.evaluate(
          () =>
            new Promise((done) => {
              let n = 0;
              const t = setInterval(() => {
                window.__add(1);
                if (++n >= 30) {
                  clearInterval(t);
                  setTimeout(done, 600);
                }
              }, 120);
            })
        );
        const f = await frames(page);
        const off = f.filter((x) => x.gap > 1);
        let back = 0;
        for (let i = 1; i < f.length; i++) if (f[i].top < f[i - 1].top - 1) back++;
        expect(off.length === 0 && back === 0, `${off.length} of ${f.length} frames off the bottom (max ${Math.max(0, ...off.map((x) => x.gap))}px), scrollTop went back ${back} times`);
        return `${f.length} frames`;
      });
      await step(`${view} ${label}: scrolled up, new lines do not move what you read`, async () => {
        await page.mouse.move(mobile ? 200 : 1100, 300);
        await page.evaluate(() => {
          const list = document.querySelector('#chat-lines [data-virtuoso-scroller]');
          list.dispatchEvent(new WheelEvent('wheel', { deltaY: -800, bubbles: true }));
          list.scrollTop -= 800;
        });
        await page.waitForTimeout(600);
        await mark(page, 'first');
        await page.evaluate(
          () =>
            new Promise((done) => {
              let n = 0;
              const t = setInterval(() => {
                window.__add(1);
                if (++n >= 10) {
                  clearInterval(t);
                  setTimeout(done, 600);
                }
              }, 120);
            })
        );
        const f = await frames(page);
        const rows = f.map((x) => x.row).filter((x) => x !== null);
        expect(rows.length > 20, `only ${rows.length} frames saw the row`);
        expect(spread(rows) < 0.5, `the row moved ${spread(rows)}px`);
        return `${f.length} frames`;
      });
      await context.close();
    }
  }
  await browser.close();
  const passed = results.filter(Boolean).length;
  console.log(`${passed}/${results.length} passed`);
  process.exit(passed === results.length ? 0 : 1);
})();
