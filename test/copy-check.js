const COPIED_MS = 1200;

async function watchClipboard(page, mode) {
  await page.evaluate((mode) => {
    window.__copied = [];
    if (!window.__copyHooked) {
      window.__copyHooked = true;
      window.__realExec = document.execCommand.bind(document);
      if (navigator.clipboard) {
        navigator.clipboard.writeText = (text) => {
          window.__copied.push(['api', text, window.event && window.event.type]);
          return window.__copyMode === 'ok' ? Promise.resolve() : Promise.reject(new Error('denied'));
        };
      }
      document.execCommand = (c, ...r) => {
        if (c !== 'copy') return window.__realExec(c, ...r);
        const el = document.activeElement;
        window.__copied.push(['cmd', el && el.value, window.event && window.event.type]);
        return window.__copyMode !== 'dead';
      };
    }
    window.__copyMode = mode;
  }, mode);
}

async function lineWith(page, scope, text) {
  const id = await page.evaluate(([scope, text]) => {
    const bars = document.querySelectorAll(`${scope} [data-line-actions]`);
    for (const bar of [...bars].reverse()) {
      const line = bar.closest('p');
      if (!line || !line.textContent.includes(text)) continue;
      const id = 'c' + Math.random().toString(36).slice(2, 8);
      line.setAttribute('data-copy-check', id);
      return id;
    }
    return null;
  }, [scope, text]);
  if (!id) throw new Error(`no line with "${text}" in ${scope}`);
  return `[data-copy-check="${id}"]`;
}

const menuOpen = (page) => page.evaluate(() => !!document.querySelector('[data-line-menu]'));
const tipOn = (page, sel) =>
  page.evaluate((sel) => {
    const more = document.querySelector(`${sel} [data-line-action="more"]`);
    if (!more) return '';
    const m = more.getBoundingClientRect();
    return [...document.querySelectorAll('[role="tooltip"]')]
      .filter((t) => {
        const r = t.getBoundingClientRect();
        return Math.abs(r.left + r.width / 2 - (m.left + m.width / 2)) < 60 && Math.abs(m.top - r.bottom) < 60;
      })
      .map((t) => t.textContent)
      .join('|');
  }, sel);

async function openMore(page, sel) {
  await page.locator(sel).scrollIntoViewIfNeeded();
  await page.hover(sel);
  await page.click(`${sel} [data-line-action="more"]`);
  await page.waitForSelector('[data-line-menu] [data-pick="copy"]', { timeout: 5000 });
}

async function pickCopy(page, sel, mode) {
  await watchClipboard(page, mode);
  await openMore(page, sel);
  await page.evaluate(() => {
    const b = document.querySelector('[data-line-menu] [data-pick="copy"]');
    b.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: null }));
  });
  await page.waitForTimeout(100);
  if (!(await menuOpen(page))) throw new Error('a blur with no relatedTarget (mac safari and firefox) closed the menu before the click');
  await page.click('[data-line-menu] [data-pick="copy"]');
  await page.waitForTimeout(250);
  return page.evaluate(() => window.__copied);
}

async function checkCopy(page, scope, find, want) {
  const sel = await lineWith(page, scope, find);
  const ok = await pickCopy(page, sel, 'ok');
  if (!(ok[0] && ok[0][0] === 'api' && ok[0][1] === want && ok[0][2] === 'click')) throw new Error(`copy text sent ${JSON.stringify(ok)}, wanted ${JSON.stringify(want)} inside the click`);
  if (await menuOpen(page)) throw new Error('the menu stays open after the pick');
  const tip = await tipOn(page, sel);
  if (!tip.split('|').includes('copied')) throw new Error(`the ... button says "${tip}" after a copy`);
  await page.waitForTimeout(COPIED_MS + 250);
  if ((await tipOn(page, sel)).includes('copied')) throw new Error('copied is still up after 1.2s');
  const back = await pickCopy(page, sel, 'fallback');
  if (!(back[1] && back[1][0] === 'cmd' && back[1][1] === want)) throw new Error(`a refused clipboard did not fall back: ${JSON.stringify(back)}`);
  await page.waitForTimeout(COPIED_MS + 250);
  await pickCopy(page, sel, 'dead');
  const fail = await tipOn(page, sel);
  if (!fail.split('|').includes('could not copy')) throw new Error(`a failed copy says "${fail}"`);
  await page.waitForTimeout(COPIED_MS + 250);
  await openMore(page, sel);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(150);
  if (await menuOpen(page)) throw new Error('Escape left the menu open');
  await openMore(page, sel);
  await page.mouse.click(2, 2);
  await page.waitForTimeout(150);
  if (await menuOpen(page)) throw new Error('a click outside left the menu open');
  await watchClipboard(page, 'ok');
  return `copied ${JSON.stringify(want)}`;
}

module.exports = { checkCopy };
