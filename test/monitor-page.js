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
    await page.waitForSelector('#app .target', { timeout: 20000 });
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
    await page.click('#views button[data-id="calls"]');
    await page.waitForSelector('table.eps tr.ep', { timeout: 10000 });
    await page.click('#views button[data-id="containers"]');
    await page.goto(`${MON}/#tab=containers&view=arch`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('svg g.node', { timeout: 10000 });
    await page.goto(`${MON}/#tab=host`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.target', { timeout: 10000 });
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

module.exports = { pageSurvivesOddAnswers, loginGate, signIn, signedIn };

if (require.main === module) {
  (async () => {
    const MON = process.env.MONITOR_URL || 'http://127.0.0.1:3002';
    const opts = process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: process.env.BROWSER_CHANNEL || 'chrome' };
    const browser = await chromium.launch({ ...opts, headless: true });
    try {
      for (const t of [loginGate, pageSurvivesOddAnswers]) {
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
