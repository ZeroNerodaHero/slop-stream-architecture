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
    for (const path of ['/api/monitor', '/api/monitor/metrics?target=x&range=1h', '/api/monitor/timings?range=1h', '/api/monitor/timings/series?target=x&range=1h&key=k', '/api/monitor/timings/errors?target=x&key=k', '/api/monitor/architecture?target=x', '/api/monitor/architecture']) {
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
  await page.route(/\/api\/monitor\/architecture(\?|$)/, (route) => route.fulfill({ json: { at: new Date().toISOString(), machines: [{ name: 'm1' }, null, { role: 'hub' }, { name: 'm2', status: 'up', containers: 'x' }], nodes: [{ id: 'a', tag: 'nonsense' }, { id: 'm1/b', machine: 'm1', tag: 'data' }, { name: 'no id' }], edges: [{ from: 'a' }, { from: 'a', to: 'gone', what: 'x' }, { from: 'a', to: 'm1/b', cross: true }], networks: [{ name: 'n' }] } }));
  try {
    await page.goto(`${MON}/#tab=endpoints&q=no-spark`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('table.eps tr.ep', { timeout: 20000 });
    const row = (await page.textContent('table.eps tr.ep')) || '';
    expect(/no-spark-no-percentiles/.test(row), `the odd row is not in the table: "${row}"`);
    const tabs = await page.$$eval('#views button', (bs) => bs.map((b) => b.textContent));
    expect(tabs.join('|') === 'Host|Containers|Endpoints|Calls|Deploys', `the tabs read ${tabs.join(', ')}`);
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

const SHA = (c) => c.repeat(40);
const DEPLOY_FIXTURE = {
  from: 'hub',
  tried: [],
  log: {
    event_days: 7,
    deploys: [
      { id: 9, release: 'v680', commit: SHA('c'), subject: 'pages: keep old builds (#750)', pr: 750, deployed_by: 'billy', build: 'ccccccc', deployed_at: '2026-12-10T15:30:00Z' },
      { id: 8, release: 'v679', commit: SHA('b'), subject: 'Merge pull request #748 from x/y', pr: 748, deployed_by: 'eve', build: 'bbbbbbb', deployed_at: '2026-07-04T03:05:00Z' },
      { id: 7, release: 'v678', commit: SHA('a'), subject: 'no pr here', pr: null, deployed_by: '', build: 'aaaaaaa', deployed_at: '2026-12-01T00:00:00Z' },
      { id: 6, release: 'v677', commit: 'not-hex', subject: '', pr: 'x', deployed_by: 'billy', build: '', deployed_at: 'garbage' },
      null,
      { id: 5 },
    ],
    events: [
      { hour: '2026-12-10T15:00:00Z', build: 'bbbbbbb', kind: 'chunk_reload', n: 5 },
      { hour: '2026-12-10T15:00:00Z', build: 'bbbbbbb', kind: 'chunk_stuck', n: 1 },
      { hour: '2026-12-10T14:00:00Z', build: 'bbbbbbb', kind: 'chunk_reload', n: 2 },
      { hour: '2026-12-10T14:00:00Z', build: 'zzzzzzz', kind: 'chunk_reload', n: 'x' },
      { build: 'bbbbbbb' },
    ],
  },
  machines: [
    {
      name: 'hub', hub: true, reported: true, agent_build: 'ccccccc',
      pages: {
        current: 'ccccccc', files: 70, bytes: 3_000_000, loose_files: 0, loose_bytes: 0, truncated: false, scanned_at: '2026-12-10T15:31:00Z',
        releases: [
          { seq: 3, build: 'ccccccc', published_at: '2026-12-10T15:29:00Z', listed: 30, present: 30, bytes: 1_200_000, new_files: 10, new_bytes: 400_000, current: true },
          { seq: 2, build: 'bbbbbbb', published_at: '2026-12-09T15:29:00Z', listed: 30, present: 30, bytes: 1_100_000, new_files: 12, new_bytes: 450_000, current: false },
          { seq: 1, build: 'aaaaaaa', published_at: '2026-12-01T00:00:00Z', listed: 30, present: 28, bytes: 900_000, new_files: 30, new_bytes: 900_000, current: false },
          { seq: 0, build: 'previous', published_at: null, listed: 4, present: 4, bytes: 10_000, new_files: 4, new_bytes: 10_000, current: false },
          null,
        ],
      },
    },
    {
      name: 'eve', hub: false, reported: true, agent_build: 'ccccccc',
      pages: { current: 'ccccccc', files: 40, bytes: 2_000_000, loose_files: 2, loose_bytes: 5000, truncated: false, scanned_at: '2026-12-10T15:31:00Z', releases: [{ seq: 2, build: 'ccccccc', published_at: '2026-12-10T15:29:00Z', listed: 30, present: 30, bytes: 1_200_000, new_files: 10, new_bytes: 400_000, current: true }] },
    },
    { name: 'old-box', hub: false, reported: true, agent_build: '0ld0ld0', pages: null },
  ],
  now: '2026-12-10T15:32:00Z',
};

async function deploysTab(browser, MON) {
  const context = await signedIn(browser, MON, { viewport: { width: 1400, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.route(/\/api\/monitor\/deploys$/, (route) => route.fulfill({ json: DEPLOY_FIXTURE }));
  try {
    await page.goto(`${MON}/#tab=deploys`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('table.dps tbody tr td a', { timeout: 20000 });
    const tables = await page.$$eval('table.dps', (ts) => ts.map((t) => ({
      heads: [...t.querySelectorAll('thead th')].map((h) => h.textContent),
      rows: [...t.querySelectorAll('tbody tr')].map((r) => ({ cls: r.className, cells: [...r.children].map((c) => c.textContent), links: [...r.querySelectorAll('a')].map((a) => [a.textContent, a.getAttribute('href')]) })),
    })));
    expect(tables.length === 4, `${tables.length} tables: want deploys, hub, eve and stale chunks (old-box has no pages to list)`);
    const [log, hub, eve, chunks] = [tables[0], tables[1], tables[2], tables[3]];
    const col = (t, name) => t.heads.indexOf(name);
    expect(['release', 'commit', 'pr', 'deployed', 'by', 'build', 'served', 'hub', 'eve', 'reloads', 'stuck'].every((h) => log.heads.includes(h)), `the deploy table heads read ${log.heads.join(', ')}`);
    expect(!log.heads.includes('old-box'), 'a machine that reports no pages got a column');
    expect(log.rows.length === 4, `${log.rows.length} deploy rows, want 4 (a null and a row with no release dropped)`);
    const [v680, v679, v678, v677] = log.rows;
    expect(v680.cls.includes('cur') && v680.cells[col(log, 'served')] === 'current', `the newest deploy is not current: ${v680.cells.join(' | ')}`);
    const repo = 'https://github.com/ZeroNerodaHero/slop-stream-architecture';
    expect(JSON.stringify(v680.links) === JSON.stringify([['ccccccc', `${repo}/commit/${SHA('c')}`], ['#750', `${repo}/pull/750`]]), `v680 links ${JSON.stringify(v680.links)}`);
    expect(v680.cells[col(log, 'deployed')] === 'Dec 10, 09:30 CT', `15:30Z shows as ${v680.cells[col(log, 'deployed')]}, want Dec 10, 09:30 CT`);
    expect(v679.cells[col(log, 'deployed')] === 'Jul 3, 22:05 CT', `summer time shows as ${v679.cells[col(log, 'deployed')]}, want Jul 3, 22:05 CT`);
    expect(v679.cells[col(log, 'served')] === 'served' && /^on disk/.test(v679.cells[col(log, 'hub')]) && v679.cells[col(log, 'eve')] === 'pruned', `v679: ${v679.cells.join(' | ')}`);
    expect(v679.cells[col(log, 'reloads')] === '7' && v679.cells[col(log, 'stuck')] === '1', `v679 counts ${v679.cells[col(log, 'reloads')]}/${v679.cells[col(log, 'stuck')]}, want 7/1`);
    expect(/^28\/30/.test(v678.cells[col(log, 'hub')]) && v678.cells[col(log, 'by')] === '—' && v678.links.length === 1, `v678: ${v678.cells.join(' | ')}`);
    expect(!v677.links.length && v677.cells[col(log, 'deployed')] === '—' && v677.cells[col(log, 'served')] === '—', `a deploy with a bad commit and time: ${v677.cells.join(' | ')}`);
    expect(hub.rows.length === 4 && hub.rows[0].cells.at(-1) === 'current' && hub.rows[1].cells[2] === 'v679' && hub.rows[3].cells[1] === 'before retention', `hub builds: ${hub.rows.map((r) => r.cells.join(' ')).join(' / ')}`);
    expect(eve.rows.length === 1, `eve shows ${eve.rows.length} builds`);
    const heads = await page.$$eval('.dpblk h2', (hs) => hs.map((h) => h.textContent));
    expect(heads.some((h) => /old-box.*predates it/.test(h)), `old-box says nothing about its missing pages: ${heads.join(' / ')}`);
    expect(heads.some((h) => /eve.*2 loose/.test(h)), `eve's loose files are not said: ${heads.join(' / ')}`);
    expect(chunks.rows.length === 3 && chunks.rows[0].cells.slice(1).join(' ') === 'bbbbbbb v679 5 1', `stale chunk rows: ${chunks.rows.map((r) => r.cells.join(' ')).join(' / ')}`);
    expect(/CT$/.test(chunks.rows[0].cells[0]), `the hour is ${chunks.rows[0].cells[0]}`);
    expect(await page.isHidden('#ranges'), 'the range buttons show on the deploys tab');
    await page.setViewportSize({ width: 420, height: 900 });
    const narrow = await page.$eval('table.dps', (t) => [...t.querySelectorAll('thead th')].filter((h) => getComputedStyle(h).display !== 'none').map((h) => h.textContent));
    expect(!narrow.includes('build') && narrow.includes('served') && narrow.includes('hub'), `at 420px the deploy table shows ${narrow.join(', ')}`);
    expect(!errors.length, `page errors: ${errors.join(' | ')}`);
    return `${log.rows.length} deploys, current marked, commit and pr linked, times in CT across daylight saving, served/pruned/partial per machine, ${hub.rows.length} builds on the hub, a machine with no pages says why, stale chunks per hour, narrow drops the build column`;
  } finally {
    await context.close();
  }
}

async function deploysThousand(browser, MON) {
  const context = await signedIn(browser, MON, { viewport: { width: 1400, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const hex = (n) => n.toString(16).padStart(7, '0');
  const deploys = Array.from({ length: 1000 }, (_, k) => {
    const id = 2000 - k;
    return { id, release: `v${id}`, commit: hex(id).repeat(6).slice(0, 40), subject: `change ${id} (#${id})`, pr: id, deployed_by: 'billy', build: k === 950 ? 'old0950' : hex(id), deployed_at: new Date(Date.UTC(2026, 11, 10) - k * 3600e3).toISOString() };
  });
  const asked = [];
  await page.route(/\/api\/monitor\/deploys(\?|$)/, (route) => {
    const u = new URL(route.request().url());
    asked.push(u.search);
    const have = u.searchParams.get('have');
    const log = { version: 3, count: 1000, keep: 1000, events: [], event_days: 7, ...(have === '3' ? { same: true } : { deploys }) };
    const pages = { current: hex(2000), files: 10, bytes: 1000, loose_files: 0, loose_bytes: 0, scanned_at: '2026-12-10T00:00:00Z', releases: [{ seq: 1, build: 'old0950', published_at: '2026-11-01T00:00:00Z', listed: 3, present: 3, bytes: 300, new_files: 3, new_bytes: 300, current: false }] };
    route.fulfill({ json: { from: 'hub', tried: [], log, machines: [{ name: 'hub', hub: true, reported: true, pages }], now: new Date().toISOString() } });
  });
  try {
    await page.goto(`${MON}/#tab=deploys`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('table.dps tbody tr td a', { timeout: 20000 });
    const rows = () => page.$$eval('table.dps', (ts) => ts[0].querySelectorAll('tbody tr').length);
    expect((await rows()) === 100, `${await rows()} rows before the toggle, want the newest 100`);
    expect((await page.textContent('.dpall')) === 'show all 1000', `the toggle reads ${await page.textContent('.dpall')}`);
    const tag = await page.evaluate(() => document.querySelectorAll('table.dps')[1].querySelector('tbody tr').children[2].textContent);
    expect(tag === 'v1050', `the build kept from deploy 951 maps to ${tag}, want v1050`);
    const t0 = Date.now();
    await page.click('.dpall');
    await page.waitForFunction(() => document.querySelectorAll('table.dps')[0].querySelectorAll('tbody tr').length === 1000, null, { timeout: 5000 });
    const ms = Date.now() - t0;
    expect((await page.textContent('.dpall')) === 'show newest 100', 'the toggle does not offer the newest 100 back');
    const last = await page.$eval('table.dps tbody tr:last-child', (r) => r.children[0].textContent);
    expect(last === 'v1001', `the last row is ${last}, want v1001`);
    await page.click('#views button[data-id="host"]');
    await page.click('#views button[data-id="deploys"]');
    await page.waitForFunction(() => document.querySelectorAll('table.dps').length > 0, null, { timeout: 5000 });
    await page.waitForTimeout(300);
    expect(asked.some((q) => q === '?have=3'), `the page never sent the version it has: ${asked.join(' ')}`);
    expect((await rows()) === 1000, `after a same answer the table has ${await rows()} rows`);
    expect(!errors.length, `page errors: ${errors.join(' | ')}`);
    return `1000 deploys: the newest 100 first, all 1000 in ${ms} ms on the toggle, a build kept from deploy 951 maps to its tag, a same answer keeps the rows`;
  } finally {
    await context.close();
  }
}

async function machineRowAndSidebar(browser, MON) {
  const context = await signedIn(browser, MON, { viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const sideWidth = () => page.evaluate(() => Math.round(document.querySelector('.host > aside.side').getBoundingClientRect().width));
  const chartWidth = () => page.evaluate(() => { const c = document.querySelector('.host .tile canvas'); return c ? c.width : 0; });
  const saved = () => page.evaluate(() => localStorage.getItem('stats.sideWidth'));
  const cutValues = () => page.evaluate(() => [...document.querySelectorAll('.host .charts > .tile')].filter((tile) => {
    const v = tile.querySelector('.value');
    const right = tile.getBoundingClientRect().right;
    return v && (v.scrollWidth > v.clientWidth + 1 || [...v.querySelectorAll('.vp')].some((p) => p.getBoundingClientRect().right > right + 0.5));
  }).map((tile) => `${tile.querySelector('.label').textContent}: ${tile.querySelector('.value').textContent}`));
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
    const many = names.length > 1;
    const hashBox = () => new URLSearchParams(new URL(page.url()).hash.slice(1)).get('box');
    const selected = () => page.$$eval('.mrow .mcard.on', (as) => as.map((a) => a.dataset.box).join(','));
    const sideBox = () => page.evaluate(() => { const c = document.querySelector('.host aside.side [data-name]'); return c ? c.dataset.name : null; });

    await page.goto(MON, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.mrow .mcard', { timeout: 20000 });
    await page.waitForSelector('.host > .grip', { timeout: 20000 });
    const cards = await page.$$eval('.mrow .mcard[data-box]', (as) => as.map((a) => a.dataset.box));
    expect(cards.join(',') === names.join(','), `the row has ${cards.join(',')} for boxes ${names.join(',')}`);
    expect((await selected()) === names[0], `the first box is not the one selected: "${await selected()}"`);
    expect((await sideBox()) === names[0], `the sidebar shows ${await sideBox()}, not ${names[0]}`);
    expect(!(await page.$('#back')), 'there is still a back button');
    expect(!(await page.isVisible('#box')), 'the host tab shows the box picker beside the row');
    const rowTop = await page.$eval('.mrow', (r) => r.getBoundingClientRect().bottom);
    const hostTop = await page.$eval('.host', (h) => h.getBoundingClientRect().top);
    expect(rowTop <= hostTop, `the row (bottom ${rowTop}) is not above the host view (top ${hostTop})`);

    let pick = names[0];
    let containers = 'one box';
    if (many) {
      pick = (state.targets.find((t, i) => i > 0 && t.status === 'up') || state.targets[1]).name;
      await page.click(`.mrow .mcard[data-box="${pick}"]`);
      await page.waitForFunction((b) => document.querySelector('.mrow .mcard.on')?.dataset.box === b, pick, { timeout: 10000 });
      expect(hashBox() === pick, `selecting ${pick} gave ${page.url()}`);
      expect((await sideBox()) === pick, `selecting ${pick} shows ${await sideBox()} in the sidebar`);
      expect((await page.$$('.mrow .mcard')).length === names.length, 'selecting a box changed the row');
      await page.goBack();
      await page.waitForFunction((b) => document.querySelector('.mrow .mcard.on')?.dataset.box === b, names[0], { timeout: 10000 });
      await page.goForward();
      await page.waitForFunction((b) => document.querySelector('.mrow .mcard.on')?.dataset.box === b, pick, { timeout: 10000 });
      const last = names[names.length - 1];
      await page.goto(`${MON}/#box=${encodeURIComponent(last)}`, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction((b) => document.querySelector('.mrow .mcard.on')?.dataset.box === b, last, { timeout: 10000 });
      await page.click(`.mrow .mcard[data-box="${pick}"]`);
      await page.waitForFunction((b) => document.querySelector('.mrow .mcard.on')?.dataset.box === b, pick, { timeout: 10000 });

      const fleet = await (await context.request.get(`${MON}/api/monitor/machines`)).json();
      const want = (fleet.machines || []).map((m) => m.name).sort();
      await page.click('#views button[data-id="containers"]');
      await page.waitForSelector('.fleet .fcard', { timeout: 15000 });
      const shownCards = (await page.$$eval('.fleet .fcard[data-box]', (cs) => cs.map((c) => c.dataset.box))).sort();
      expect(shownCards.join(',') === want.join(','), `with ${pick} picked on the host tab, containers shows ${shownCards.join(',')} of ${want.join(',')}`);
      expect(!(await page.isVisible('#box')), 'the containers machines view shows a box picker');
      await page.click('button[aria-pressed]:has-text("table and graphs")');
      await page.waitForTimeout(500);
      expect(!(await page.isVisible('#box')), 'the containers table shows a box picker');
      await page.click('#views button[data-id="host"]');
      await page.waitForFunction((b) => document.querySelector('.mrow .mcard.on')?.dataset.box === b, pick, { timeout: 10000 });
      containers = `containers shows all ${want.length} machines with ${pick} picked`;
    }
    await page.waitForSelector('.host > .grip', { timeout: 10000 });

    const start = await sideWidth();
    expect(Math.abs(start - 360) <= 1, `the sidebar starts at ${start}px`);
    const tiles = await page.$$eval('.host .charts > .tile', (ts) => ts.length);
    const cut1 = await cutValues();
    expect(!cut1.length, `tile values cut off: ${cut1.join(' | ')}`);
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
    await page.waitForTimeout(200);
    const cut2 = await cutValues();
    expect(!cut2.length, `tile values cut off beside a 600px sidebar: ${cut2.join(' | ')}`);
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
    expect(await page.isVisible('.mrow .mcard.on'), 'the row is gone on a narrow screen');
    const row = await page.$eval('.mrow', (r) => ({ sw: r.scrollWidth, cw: r.clientWidth, h: r.getBoundingClientRect().height }));
    expect(row.h < 120, `the row is ${row.h}px high on a narrow screen`);
    if (names.length >= 3) expect(row.sw > row.cw, `the row does not scroll sideways at 600px: ${JSON.stringify(row)}`);
    expect(!errors.length, `page errors: ${errors.join(' | ')}`);
    return `a row of ${names.length} machine cards above the host view, ${tiles} tiles with no value cut off beside a 360 or 600px sidebar, ${many ? `select ${pick}, browser back and forward, #box= in the url, ${containers}, ` : ''}drag 360 to ${grown}px, clamped 180 to 600, reload keeps ${kept}px, double-click resets, no grip at 600px wide`;
  } finally {
    await context.close();
  }
}

async function architectureEveryMachine(browser, MON) {
  const context = await signedIn(browser, MON, { viewport: { width: 1400, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const hashOf = (k) => new URLSearchParams(new URL(page.url()).hash.slice(1)).get(k);
  const drawn = () => page.evaluate(() => {
    const svg = document.querySelector('svg.arch');
    const op = (g) => Number(getComputedStyle(g).opacity);
    return {
      filtered: svg.classList.contains('filtered'),
      heads: [...svg.querySelectorAll('g.ghead')].map((g) => g.dataset.group),
      roots: svg.querySelectorAll('g.node.root').length,
      ctl: svg.querySelectorAll('g.ctl').length,
      cards: svg.querySelectorAll('g.node[data-id]').length,
      ids: [...svg.querySelectorAll('g.node[data-id]:not(.rset), g.rset g.inst[data-id]')].map((g) => g.dataset.id),
      sets: [...svg.querySelectorAll('g.rset')].map((g) => ({ id: g.dataset.id, rows: [...g.querySelectorAll('g.inst')].map((r) => r.dataset.id) })),
      tagged: svg.querySelectorAll('g.node[data-id] rect.tg').length,
      cross: svg.querySelectorAll('g.edge.x-box').length,
      hit: [...svg.querySelectorAll('g.node[data-id].fm')].flatMap((g) => {
        if (!g.classList.contains('rset')) return [g.dataset.id];
        const marked = [...g.querySelectorAll('g.inst.im')];
        return (marked.length ? marked : [...g.querySelectorAll('g.inst')]).map((r) => r.dataset.id);
      }),
      dimmed: [...svg.querySelectorAll('g.node[data-id]:not(.fm)')].filter((g) => op(g) < 0.9).length,
      litEdges: [...svg.querySelectorAll('g.edge.fe')].filter((g) => op(g) > 0.9).length,
    };
  });
  const overlaps = () => page.evaluate(() => {
    const bs = [...document.querySelectorAll('svg.arch g.node')].map((g) => ({ id: g.dataset.id || g.dataset.group || 'fleet', r: g.querySelector('rect.box').getBoundingClientRect() }));
    const out = [];
    for (let i = 0; i < bs.length; i++) for (let j = i + 1; j < bs.length; j++) {
      const a = bs[i].r, b = bs[j].r;
      if (a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1) out.push(`${bs[i].id} and ${bs[j].id}`);
    }
    return out;
  });
  try {
    const state = await (await context.request.get(`${MON}/api/monitor`)).json();
    const g = await (await context.request.get(`${MON}/api/monitor/architecture`)).json();
    const names = state.targets.map((t) => t.name);
    expect(g.machines.map((m) => m.name).sort().join(',') === [...names].sort().join(','), `the graph has machines ${g.machines.map((m) => m.name).join(',')} for boxes ${names.join(',')}`);
    const containers = g.nodes.filter((n) => !n.outside && !n.remote);
    const setKey = (n) => `${n.machine || ''}/${n.project || ''}/${n.role || n.service.replace(/-([2-8])$/, '')}`;
    const bySet = new Map();
    for (const n of containers.filter((c) => c.service)) bySet.set(setKey(n), [...(bySet.get(setKey(n)) || []), n.id]);
    const wantSets = [...bySet].filter(([, ids]) => ids.length > 1).map(([k, ids]) => ({ id: `set:${k}`, ids }));
    const folds = wantSets.reduce((a, r) => a + r.ids.length - 1, 0);
    const endOf = new Map(wantSets.flatMap((r) => r.ids.map((id) => [id, r.id])));
    const end = (id) => endOf.get(id) || id;
    expect(containers.every((n) => n.machine && n.id === `${n.machine}/${n.name}` && n.tag), 'a container without its machine, a machine-prefixed id or a tag');

    await page.goto(`${MON}/#tab=containers&view=arch`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('svg.arch g.node', { timeout: 20000 });
    await page.waitForTimeout(500);
    expect(!(await page.isVisible('#box')), 'the architecture shows a box picker');
    let d = await drawn();
    const machineHeads = d.heads.filter((k) => k.startsWith('m:')).map((k) => k.slice(2));
    expect(machineHeads.join(',') === g.machines.map((m) => m.name).join(','), `machine groups ${machineHeads.join(',')} for machines ${g.machines.map((m) => m.name).join(',')}`);
    expect(d.roots === 1, `${d.roots} fleet roots`);
    const outsideHeads = d.heads.filter((k) => k === 'o:').length;
    expect(outsideHeads === (g.nodes.some((n) => n.remote || (n.outside && !n.machine)) ? 1 : 0), `${outsideHeads} outside groups`);
    expect(d.ctl === d.heads.length - outsideHeads + d.cards, `${d.ctl} control edges for ${d.heads.length - outsideHeads} groups under fleet and ${d.cards} cards`);
    expect(d.ids.length === g.nodes.length, `${d.ids.length} nodes drawn of ${g.nodes.length}`);
    const setsDrawn = d.sets.map((r) => `${r.id}=${r.rows.slice().sort().join('+')}`).sort().join(',');
    const setsWanted = wantSets.map((r) => `${r.id}=${r.ids.slice().sort().join('+')}`).sort().join(',');
    expect(setsDrawn === setsWanted, `replica cards ${setsDrawn || 'none'}, want ${setsWanted || 'none'}`);
    expect(d.cards === g.nodes.length - folds, `${d.cards} cards for ${g.nodes.length} nodes in ${wantSets.length} replica sets`);
    const clash = await overlaps();
    expect(!clash.length, `boxes overlap grouped by machine: ${clash.join('; ')}`);
    expect(!d.filtered && d.dimmed === 0, `with no filter ${d.dimmed} nodes are dimmed`);
    expect(d.tagged === g.nodes.filter((n) => !n.outside).length - folds, `${d.tagged} cards carry a tag stripe`);
    const crossing = new Set(g.edges.filter((e) => e.cross && end(e.from) !== end(e.to)).map((e) => `${end(e.from)}|${end(e.to)}|${e.what}`)).size;
    expect(d.cross === crossing, `${d.cross} dashed edges drawn for ${crossing} across machines`);

    const tag = containers[0] ? containers[0].tag : null;
    let filtered = 'no containers to filter';
    if (tag) {
      await page.click(`.afbar .tags button[data-tag="${tag}"]`);
      d = await drawn();
      const want = g.nodes.filter((n) => !n.outside && (['edge', 'app', 'data', 'media', 'ops'].includes(n.tag) ? n.tag : 'other') === tag).map((n) => n.id).sort();
      expect(d.filtered && d.hit.sort().join(',') === want.join(','), `tag ${tag} lit ${d.hit.join(',')}, want ${want.join(',')}`);
      expect(d.ids.length === g.nodes.length, 'the filter removed nodes instead of dimming them');
      expect(d.dimmed === g.nodes.length - want.length || d.dimmed > 0, `tag ${tag} dimmed ${d.dimmed}`);
      expect(hashOf('at') === tag, `the hash has at=${hashOf('at')}`);

      const machine = containers[containers.length - 1].machine;
      await page.click('.afbtn');
      await page.click(`.afmenu [data-k="m"][data-v="${machine}"]`);
      d = await drawn();
      const both = g.nodes.filter((n) => want.includes(n.id) && n.machine === machine).map((n) => n.id).sort();
      expect(d.hit.sort().join(',') === both.join(','), `tag ${tag} on ${machine} lit ${d.hit.join(',')}, want ${both.join(',')}`);
      expect(hashOf('am') === machine, `the hash has am=${hashOf('am')}`);

      const other = containers.find((n) => !both.includes(n.id));
      if (other) {
        await page.fill('.afq', other.name);
        await page.click(`.afmenu [data-k="c"][data-v="${other.id}"]`);
        d = await drawn();
        expect(d.hit.includes(other.id) && d.hit.length === both.length + 1, `adding ${other.id} lit ${d.hit.join(',')}`);
        expect(hashOf('ac') === other.id, `the hash has ac=${hashOf('ac')}`);
      }
      await page.keyboard.press('Escape');
      expect(await page.isHidden('.afmenu'), 'Escape left the filter menu open');
      const lit = d.hit.slice().sort().join(',');
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForSelector('svg.arch.filtered g.node.fm', { timeout: 20000 });
      d = await drawn();
      expect(d.hit.sort().join(',') === lit, `after a reload the filter lit ${d.hit.join(',')}, was ${lit}`);
      const chips = await page.$$eval('.afchip', (cs) => cs.length);
      expect(chips === (other ? 3 : 2), `${chips} chips for the filter`);
      await page.click('.agrp button[data-group="feature"]');
      await page.waitForSelector('svg.arch g.ghead[data-group^="f:"]', { timeout: 10000 });
      d = await drawn();
      expect(d.hit.sort().join(',') === lit, `grouped by feature the filter lit ${d.hit.join(',')}, was ${lit}`);
      expect(d.ids.length === g.nodes.length, `grouped by feature ${d.ids.length} nodes drawn of ${g.nodes.length}`);
      expect(hashOf('group') === 'feature' && hashOf('at') === tag, `the hash after grouping by feature: ${page.url()}`);
      await page.click('.agrp button[data-group="machine"]');
      await page.waitForSelector('svg.arch g.ghead[data-group^="m:"]', { timeout: 10000 });
      expect(!hashOf('group') && hashOf('at') === tag, `the hash after grouping by machine again: ${page.url()}`);
      await page.click('.afclear');
      d = await drawn();
      expect(!d.filtered && !d.hit.length && d.dimmed === 0, 'clear left the graph filtered');
      expect(!hashOf('at') && !hashOf('am') && !hashOf('ac'), `clear left the hash ${page.url()}`);
      filtered = `tag ${tag}, then ${machine}${other ? `, plus ${other.id}` : ''}: lit and dimmed, kept in the hash and over a reload, clear resets`;
    }

    let tree = 'no containers to group';
    const host = containers[0] && g.machines.find((m) => m.name === containers[0].machine);
    if (host) {
      const members = g.nodes.filter((n) => n.machine === host.name).length;
      await page.click(`svg.arch g.ghead[data-group="m:${host.name}"]`);
      await page.waitForSelector(`svg.arch g.ghead.folded[data-group="m:${host.name}"]`, { timeout: 10000 });
      d = await drawn();
      expect(d.ids.length === g.nodes.length - members, `folding ${host.name} left ${d.ids.length} nodes of ${g.nodes.length}, ${members} on it`);
      expect(hashOf('fold') === `m:${host.name}`, `the hash after folding: ${page.url()}`);
      await page.click(`svg.arch g.ghead[data-group="m:${host.name}"]`);
      await page.waitForSelector(`svg.arch g.ghead:not(.folded)[data-group="m:${host.name}"]`, { timeout: 10000 });
      expect((await drawn()).ids.length === g.nodes.length && !hashOf('fold'), 'unfolding did not bring the containers back');

      await page.goto(`${MON}/#tab=containers&view=arch&group=feature`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('svg.arch g.ghead[data-group^="f:"]', { timeout: 20000 });
      d = await drawn();
      const tags = [...new Set(g.nodes.filter((n) => !n.remote && !(n.outside && !n.machine)).map((n) => (['edge', 'app', 'data', 'media', 'ops'].includes(n.tag) ? n.tag : 'other')))];
      const fheads = d.heads.filter((k) => k.startsWith('f:')).map((k) => k.slice(2));
      expect(fheads.sort().join(',') === tags.sort().join(','), `feature groups ${fheads.join(',')} for tags ${tags.join(',')}`);
      expect(d.ids.length === g.nodes.length && d.roots === 1, `grouped by feature from the url: ${d.ids.length} nodes, ${d.roots} roots`);
      const labels = await page.evaluate((cs) => cs.filter((c) => { const e = document.querySelector(`svg.arch g.node[data-id="${CSS.escape(c.id)}"]`) || (document.querySelector(`svg.arch g.inst[data-id="${CSS.escape(c.id)}"]`) || { closest: () => null }).closest('g.rset'); return !e || !e.textContent.includes(c.machine.slice(0, 10)); }).map((c) => c.id), containers.map((c) => ({ id: c.id, machine: c.machine })));
      expect(!labels.length, `grouped by feature, no machine on ${labels.join(', ')}`);
      const clash2 = await overlaps();
      expect(!clash2.length, `boxes overlap grouped by feature: ${clash2.join('; ')}`);
      expect(await page.getAttribute('.agrp button[data-group="feature"]', 'aria-pressed') === 'true', 'the feature button is not pressed');
      tree = `fleet over ${machineHeads.length} machines, ${host.name} folds and unfolds, by feature ${fheads.length} groups from the url with each container's machine`;
    }

    const shaOf = (n) => (n.revision || (/^[0-9a-f]{7,40}$/.test(String(n.image || '').split('/').pop().split(':')[1] || '') ? String(n.image).split(':').pop() : '')).slice(0, 7);
    const keyOf = (n) => n.role || String(n.service || n.name).replace(/-([2-8])$/, '');
    const runs = containers.filter((n) => n.state === 'running' && shaOf(n));
    const newest = new Map();
    for (const n of runs) {
      const rel = n.release ? Number(n.release.slice(1)) : -1;
      const had = newest.get(keyOf(n));
      if (!had || rel > had.rel) newest.set(keyOf(n), { rel, sha: shaOf(n) });
    }
    const wantOld = runs.filter((n) => n.release && runs.some((m) => keyOf(m) === keyOf(n) && m.release) && shaOf(n) !== newest.get(keyOf(n)).sha).map((n) => n.id).sort();
    const vers = await page.evaluate(() => ({
      shown: [...document.querySelectorAll('svg.arch .ver')].map((t) => (t.closest('g.inst[data-id]') || t.closest('g.node[data-id]')).dataset.id),
      old: [...document.querySelectorAll('svg.arch .ver.vold')].map((t) => (t.closest('g.inst[data-id]') || t.closest('g.node[data-id]')).dataset.id).sort(),
      dotAfter: [...document.querySelectorAll('svg.arch .ver')].filter((t) => {
        const v = t.getBoundingClientRect();
        const box = t.closest('g.inst[data-id]') || t.closest('g.node[data-id]');
        return ![...box.querySelectorAll('rect.hd')].some((d) => { const r = d.getBoundingClientRect(); return Math.abs((r.top + r.bottom) / 2 - (v.top + v.bottom) / 2) < 5 && r.right <= v.left && v.left - r.right < 8; });
      }).map((t) => (t.closest('g.inst[data-id]') || t.closest('g.node[data-id]')).dataset.id),
    }));
    expect(!vers.dotAfter.length, `no status dot just before the version on ${vers.dotAfter.join(', ')}`);
    expect(containers.every((n) => vers.shown.includes(n.id)), `no version on ${containers.filter((n) => !vers.shown.includes(n.id)).map((n) => n.id).join(', ')}`);
    if (runs.some((n) => n.release)) expect(vers.old.join(',') === wantOld.join(','), `outdated in red ${vers.old.join(',') || 'none'}, want ${wantOld.join(',') || 'none'}`);

    let replicas = 'no replicas to collapse';
    if (wantSets.length) {
      const r = wantSets[0], second = r.ids[1];
      await page.goto(`${MON}/#tab=containers&view=arch&ac=${encodeURIComponent(second)}`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('svg.arch.filtered g.rset.fm', { timeout: 20000 });
      const marked = await page.$$eval('svg.arch g.rset g.inst.im', (rs) => rs.map((x) => x.dataset.id));
      expect(marked.join(',') === second, `filtering ${second} marked rows ${marked.join(',') || 'none'}`);
      const row = `svg.arch g.rset[data-id="${r.id}"] g.inst[data-id="${second}"]`;
      await page.hover(row);
      const tip = await page.textContent('.arch-wrap .tip b');
      const want = g.nodes.find((n) => n.id === second).name;
      expect(tip === want, `hovering the row tips ${tip}, want ${want}`);
      await page.click(row);
      await page.waitForSelector('.np-head .name', { timeout: 5000 });
      const named = await page.textContent('.np-head .name');
      expect(named === want, `clicking the row opened ${named}, want ${want}`);
      const pinnedRow = await page.$eval(row, (x) => x.classList.contains('ipin'));
      const pinnedCard = await page.$eval(`svg.arch g.rset[data-id="${r.id}"]`, (x) => x.classList.contains('pinned'));
      expect(pinnedRow && pinnedCard, 'the clicked row and its card are not marked pinned');
      const card = `svg.arch g.rset[data-id="${r.id}"]`;
      const order = await page.$$eval(`${card} g.inst`, (rs) => rs.map((x) => x.dataset.id));
      const k = order.length;
      const nameOf = (id) => g.nodes.find((n) => n.id === id).name;
      const onPanel = async (id, how) => {
        await page.waitForFunction((n) => (document.querySelector('.np-head .name') || {}).textContent === n, nameOf(id), { timeout: 5000 }).catch(() => {});
        const s = await page.evaluate((c) => ({
          name: (document.querySelector('.np-head .name') || {}).textContent,
          of: (document.querySelector('.np-switch .of') || {}).textContent,
          chips: [...document.querySelectorAll('.np-switch .chips button')].map((b) => `${b.textContent}${b.classList.contains('on') ? '*' : ''}`).join(' '),
          rows: [...document.querySelectorAll(`${c} g.inst.ipin`)].map((x) => x.dataset.id).join(','),
        }), card);
        const i = order.indexOf(id);
        expect(s.name === nameOf(id), `${how}: the panel shows ${s.name}, want ${nameOf(id)}`);
        expect(s.of === `#${i + 1} of ${k}`, `${how}: the switcher says ${s.of}, want #${i + 1} of ${k}`);
        expect(s.chips === order.map((_, j) => `#${j + 1}${j === i ? '*' : ''}`).join(' '), `${how}: the chips are ${s.chips}`);
        expect(s.rows === id, `${how}: rows marked ${s.rows || 'none'}, want ${id}`);
        expect(hashOf('node') === id, `${how}: the hash has node ${hashOf('node')}, want ${id}`);
      };
      await onPanel(second, 'clicking a row');
      await page.keyboard.press('ArrowRight');
      await onPanel(order[(order.indexOf(second) + 1) % k], 'arrow right');
      await page.click('.np-switch button[aria-label="previous instance"]');
      await onPanel(second, 'the ‹ button');
      await page.click('.np-switch .chips button >> nth=0');
      await onPanel(order[0], 'the #1 chip');
      await page.keyboard.press('ArrowLeft');
      await onPanel(order[k - 1], 'arrow left from #1');
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForSelector(`${card} g.inst.ipin`, { timeout: 20000 });
      await onPanel(order[k - 1], 'after a reload');
      await page.click(`${card} text.nm`);
      await page.waitForFunction(() => !document.querySelector('.np-head'), null, { timeout: 5000 });
      expect(!hashOf('node'), `clicking the open card's header left node ${hashOf('node')} in the hash`);
      await page.click(`${card} text.nm`);
      await onPanel(order[0], 'clicking the header');
      await page.click(`${card} text.sub`, { position: { x: 2, y: 2 } });
      await page.waitForFunction(() => !document.querySelector('.np-head'), null, { timeout: 5000 });
      await page.click(`${card} rect.box`, { position: { x: 60, y: 36 } });
      await onPanel(order[0], 'clicking the card body');
      const single = containers.find((n) => !endOf.has(n.id));
      if (single) {
        await page.click(`svg.arch g.node[data-id="${single.id}"]`);
        await page.waitForFunction((n) => (document.querySelector('.np-head .name') || {}).textContent === n, single.name, { timeout: 5000 });
        expect(!(await page.$('.np-switch')), `${single.name} on its own shows an instance switcher`);
        expect(hashOf('node') === single.id, `the hash has node ${hashOf('node')} for ${single.id}`);
        await page.keyboard.press('ArrowRight');
        expect((await page.textContent('.np-head .name')) === single.name, 'an arrow moved off a container with no instances');
      }
      await page.goto(`${MON}/#tab=containers&view=arch`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('svg.arch g.rset', { timeout: 20000 });
      await page.waitForTimeout(300);
      const clash3 = await overlaps();
      expect(!clash3.length, `boxes overlap with replica cards: ${clash3.join('; ')}`);
      replicas = `${wantSets.map((x) => `${x.id} ×${x.ids.length}`).join(', ')} in one card each, a filtered instance marks its row, hover tips it, a click on the card opens #1 and on a row that instance, ‹ › chips and arrows switch instance, the open one is kept in the hash`;
    }

    await page.setViewportSize({ width: 600, height: 900 });
    const h = await page.evaluate(() => document.querySelector('.arch-wrap').getBoundingClientRect().height);
    expect(h > 300, `the graph is ${h}px high on a narrow screen`);
    expect(!errors.length, `page errors: ${errors.join(' | ')}`);
    return `${g.machines.length} machine groups, ${g.nodes.length} nodes, ${crossing} edges across machines, no picker; ${filtered}, the same in either grouping; ${tree}; ${replicas}; a version after its status dot on all ${containers.length}, ${vers.old.length} outdated in red; ${Math.round(h)}px of graph at 600px wide`;
  } finally {
    await context.close();
  }
}

module.exports = { pageSurvivesOddAnswers, loginGate, machineRowAndSidebar, architectureEveryMachine, deploysTab, deploysThousand, signIn, signedIn };

if (require.main === module) {
  (async () => {
    const MON = process.env.MONITOR_URL || 'http://127.0.0.1:3002';
    const opts = process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: process.env.BROWSER_CHANNEL || 'chrome' };
    const browser = await chromium.launch({ ...opts, headless: true });
    try {
      for (const t of [loginGate, machineRowAndSidebar, deploysTab, deploysThousand, pageSurvivesOddAnswers]) {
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
