const { chromium } = require('playwright');

const expect = (cond, what) => {
  if (!cond) throw new Error(what);
};

const rewrite = (change) => async (route) => {
  try {
    const res = await route.fetch();
    const j = await res.json();
    change(j);
    await route.fulfill({ response: res, json: j });
  } catch {
    await route.abort().catch(() => {});
  }
};

const STATS_USER = process.env.STATS_USER || 'test';
const STATS_PASSWORD = process.env.STATS_PASSWORD || 'test';

async function signIn(context, MON, user = STATS_USER, password = STATS_PASSWORD) {
  const res = await (context.request || context).post(`${MON}/api/monitor/login`, { data: { user, password } });
  expect(res.status() === 204, `sign-in as ${user} answered ${res.status()}`);
  const value = ((res.headers()['set-cookie'] || '').match(/stats_session=([^;]+)/) || [])[1];
  expect(value, 'sign-in set no stats_session cookie');
  if (context.addCookies) await context.addCookies([{ name: 'stats_session', value, url: MON }]);
  return `stats_session=${value}`;
}

async function signedIn(browser, MON, opts = {}) {
  const context = await browser.newContext(opts);
  await signIn(context, MON);
  return context;
}

async function loginGate(browser, MON) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const asked = [];
  page.on('request', (r) => { const u = new URL(r.url()); if (u.pathname.startsWith('/api/')) asked.push(`${r.method()} ${u.pathname}`); });
  try {
    await page.goto(`${MON}/#box=all&tab=host`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#login', { timeout: 10000 });
    await page.waitForTimeout(6000);
    expect(!asked.length, `before signing in the page asked ${asked.join(', ')}`);
    expect(!(await page.$('#app')), 'the dashboard is in the page before signing in');
    const html = await page.content();
    expect(!/\/api\/monitor\/metrics|uptime_24h/.test(html), 'the login page carries the dashboard');
    for (const path of ['/api/monitor', '/api/monitor/metrics?target=x&range=1h', '/api/monitor/timings?range=1h', '/api/monitor/timings/series?target=x&range=1h&key=k', '/api/monitor/timings/errors?target=x&key=k', '/api/monitor/architecture?target=x']) {
      const st = (await context.request.get(`${MON}${path}`)).status();
      expect(st === 401, `${path} answered ${st} without a session`);
    }

    await page.fill('#user', STATS_USER);
    await page.fill('#password', `${STATS_PASSWORD}-wrong`);
    await page.click('#go');
    await page.waitForFunction(() => document.getElementById('why').textContent.length > 0, null, { timeout: 5000 });
    const said = await page.textContent('#why');
    expect(/wrong/.test(said), `a wrong password said "${said}"`);
    expect(!asked.some((a) => a !== 'POST /api/monitor/login'), `a wrong password let it ask ${asked.join(', ')}`);

    await page.fill('#password', STATS_PASSWORD);
    await page.click('#go');
    await page.waitForSelector('#app .mcard, #app .target', { timeout: 20000 });
    expect(/box=all&tab=host/.test(page.url()), `signing in lost the url: ${page.url()}`);
    const cookie = (await context.cookies(MON)).find((c) => c.name === 'stats_session');
    expect(cookie && cookie.httpOnly && cookie.sameSite === 'Strict', `the session cookie: ${JSON.stringify(cookie)}`);
    const polls = asked.filter((a) => a === 'GET /api/monitor').length;
    await page.waitForTimeout(6000);
    expect(asked.filter((a) => a === 'GET /api/monitor').length > polls, 'signed in, the page does not poll');

    await context.clearCookies();
    await page.waitForSelector('#login', { timeout: 15000 });
    expect(!(await page.$('#app')), 'after the session went, the dashboard stayed');

    await page.fill('#user', STATS_USER);
    await page.fill('#password', STATS_PASSWORD);
    await page.click('#go');
    await page.waitForSelector('#signout', { timeout: 20000 });
    const old = (await context.cookies(MON)).find((c) => c.name === 'stats_session');
    await page.click('#signout');
    await page.waitForSelector('#login', { timeout: 10000 });
    const after = await context.request.get(`${MON}/api/monitor`, { headers: { cookie: `stats_session=${old.value}` } });
    expect(after.status() === 401, `a signed-out session still answers ${after.status()}`);
    expect(!errors.length, `page errors: ${errors.join(' | ')}`);
    return 'login form only, 401s, wrong password, sign in keeps the url and polls, an expired session and sign out go back to the form';
  } finally {
    await context.close();
  }
}

async function pageSurvivesOddAnswers(browser, MON) {
  const context = await signedIn(browser, MON, { viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  let flip = false;
  let loads = 0;
  page.on('load', () => { loads += 1; });
  await page.route(/\/api\/monitor$/, rewrite((j) => {
    if (flip) j.monitor.build = `${j.monitor.build}-next`;
  }));
  await page.route(/\/api\/monitor\/timings\?/, rewrite((j) => {
    const target = (j.rows[0] && j.rows[0].target) || 'local';
    j.rows = [
      ...j.rows,
      { target, key: 'odd', kind: 'http', method: 'GET', name: '/no-spark-no-percentiles', src: 'api', n: 3 },
      { target, kind: 'db', name: null, n: '7', p95: 'x', spark: null },
      { target, kind: 'redis', method: 'GET', name: 'GET', src: 'api', n: 1, spark: 'not a list', b: 5 },
      {},
      null,
    ];
    j.totals = [...(j.totals || []), { kind: 'http' }, null];
  }));
  await page.route(/\/api\/monitor\/architecture\?/, (route) => route.fulfill({ json: { at: new Date().toISOString(), nodes: [{ id: 'a' }, { name: 'no id' }], edges: [{ from: 'a' }, { from: 'a', to: 'gone', what: 'x' }], networks: [{ name: 'n' }] } }));
  try {
    await page.goto(`${MON}/#tab=endpoints&q=no-spark`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('table.eps tr.ep', { timeout: 20000 });
    const row = (await page.textContent('table.eps tr.ep')) || '';
    expect(/no-spark-no-percentiles/.test(row), `the odd row is not in the table: "${row}"`);
    const tabs = await page.$$eval('#views button', (bs) => bs.map((b) => b.textContent));
    expect(tabs.join('|') === 'Host|Containers|Endpoints|Calls', `the tabs read ${tabs.join(', ')}`);
    await page.click('#views button[data-id="calls"]');
    await page.waitForSelector('table.eps tr.ep', { timeout: 10000 });
    await page.click('#views button[data-id="containers"]');
    await page.goto(`${MON}/#tab=containers&view=arch`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('svg g.node', { timeout: 10000 });
    await page.goto(`${MON}/#tab=host`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.mcard, .target', { timeout: 10000 });
    await page.waitForTimeout(6000);
    const ok = await page.getAttribute('#status', 'data-ok');
    const said = (await page.getAttribute('#status', 'title')) || '';
    expect(ok === 'true', `the status dot is not ok: "${said}"`);
    expect(!errors.length, `page errors: ${errors.join(' | ')}`);
    const before = loads;
    flip = true;
    const until = Date.now() + 15000;
    while (loads === before && Date.now() < until) await page.waitForTimeout(250);
    expect(loads > before, 'a new monitor build did not reload the page');
    await page.waitForTimeout(6000);
    expect(loads === before + 1, `the page reloaded ${loads - before} times for one new build`);
    return 'missing spark and fields, a broken graph answer and a new build: the page keeps drawing, reloads once';
  } finally {
    await context.close();
  }
}

async function machineListAndSidebar(browser, MON) {
  const context = await signedIn(browser, MON, { viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const sideWidth = () => page.evaluate(() => Math.round(document.querySelector('.host > aside.side').getBoundingClientRect().width));
  const chartWidth = () => page.evaluate(() => { const c = document.querySelector('.host .tile canvas'); return c ? c.width : 0; });
  const saved = () => page.evaluate(() => localStorage.getItem('stats.sideWidth'));
  const drag = async (dx) => {
    const g = await page.$('.host > .grip');
    const b = await g.boundingBox();
    const x = b.x + b.width / 2, y = b.y + b.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    for (let i = 1; i <= 8; i += 1) await page.mouse.move(x + (dx * i) / 8, y);
    await page.mouse.up();
  };
  try {
    const state = await (await context.request.get(`${MON}/api/monitor`)).json();
    const names = state.targets.map((t) => t.name);
    expect(names.length > 0, 'the monitor watches no box');
    await page.goto(MON, { waitUntil: 'domcontentloaded' });
    const many = names.length > 1;
    if (!many) {
      await page.waitForSelector('.host > .grip', { timeout: 20000 });
      expect(!(await page.$('#back')), 'one box shows a back button');
      await page.goto(`${MON}/#box=`, { waitUntil: 'domcontentloaded' });
    }
    await page.waitForSelector('#app .machines .mcard', { timeout: 20000 });
    const cards = await page.$$eval('.mcard[data-box]', (as) => as.map((a) => a.dataset.box));
    expect(cards.length === names.length && names.every((n) => cards.includes(n)), `cards ${cards.join(',')} for boxes ${names.join(',')}`);
    expect(!(await page.isVisible('#back')), 'the list shows a back button');
    const pick = (state.targets.find((t) => t.status === 'up') || state.targets[0]).name;

    await page.click(`.mcard[data-box="${pick}"]`);
    await page.waitForSelector('.host > .grip', { timeout: 10000 });
    expect(new URLSearchParams(new URL(page.url()).hash.slice(1)).get('box') === pick, `opening ${pick} gave ${page.url()}`);
    expect(!(await page.$('header #back')), 'the back button is in the header');
    if (many) {
      expect(await page.isVisible('.host .charts > .meta > #back'), 'a box shows no back button on its host line');
      await page.click('#back');
      await page.waitForSelector('.machines .mcard', { timeout: 10000 });
      await page.goBack();
      await page.waitForSelector('.host > .grip', { timeout: 10000 });
      expect(new URLSearchParams(new URL(page.url()).hash.slice(1)).get('box') === pick, `browser back went to ${page.url()}`);
    } else {
      expect(!(await page.$('#back')), 'one box shows a back button');
    }
    await page.goBack();
    await page.waitForSelector('.machines .mcard', { timeout: 10000 });
    await page.goForward();
    await page.waitForSelector('.host > .grip', { timeout: 10000 });

    const start = await sideWidth();
    expect(Math.abs(start - 360) <= 1, `the sidebar starts at ${start}px`);
    const wide = await chartWidth();
    await drag(-120);
    const grown = await sideWidth();
    expect(Math.abs(grown - 480) <= 2, `dragging 120px left made the sidebar ${grown}px`);
    if (wide) {
      await page.waitForTimeout(300);
      const narrow = await chartWidth();
      expect(narrow < wide, `the graphs did not redraw narrower: ${wide} to ${narrow}`);
    }
    await drag(-600);
    expect((await sideWidth()) === 600, `the sidebar went past 600px: ${await sideWidth()}`);
    await drag(500);
    expect((await sideWidth()) === 180, `the sidebar went under 180px: ${await sideWidth()}`);
    await drag(120);
    await drag(-120);
    const kept = await sideWidth();
    expect(Number(await saved()) === kept, `localStorage has ${await saved()} for a ${kept}px sidebar`);

    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.host > .grip', { timeout: 20000 });
    expect((await sideWidth()) === kept, `after a reload the sidebar is ${await sideWidth()}px, was ${kept}px`);
    await page.waitForTimeout(6000);
    expect((await sideWidth()) === kept, `a poll moved the sidebar to ${await sideWidth()}px`);

    await page.dblclick('.host > .grip');
    expect(Math.abs((await sideWidth()) - 360) <= 1, `double-click left the sidebar at ${await sideWidth()}px`);
    expect((await saved()) === null, `double-click left ${await saved()} in localStorage`);

    await page.setViewportSize({ width: 600, height: 900 });
    await page.waitForTimeout(200);
    expect(!(await page.isVisible('.host > .grip')), 'the grip shows on a narrow screen');
    expect(!errors.length, `page errors: ${errors.join(' | ')}`);
    return `${names.length} machine cards, open ${pick}, ${many ? 'back button on the host line and ' : ''}browser back, drag 360 to ${grown}px, clamped 180 to 600, reload keeps ${kept}px, double-click resets, no grip at 600px wide`;
  } finally {
    await context.close();
  }
}

module.exports = { pageSurvivesOddAnswers, loginGate, machineListAndSidebar, signIn, signedIn };

if (require.main === module) {
  (async () => {
    const MON = process.env.MONITOR_URL || 'http://127.0.0.1:3002';
    const opts = process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: process.env.BROWSER_CHANNEL || 'chrome' };
    const browser = await chromium.launch({ ...opts, headless: true });
    try {
      for (const t of [loginGate, machineListAndSidebar, pageSurvivesOddAnswers]) {
        try {
          console.log(`PASS  ${await t(browser, MON)}`);
        } catch (e) {
          console.log(`FAIL  ${t.name}: ${e.message}`);
          process.exitCode = 1;
        }
      }
    } finally {
      await browser.close();
    }
  })();
}
