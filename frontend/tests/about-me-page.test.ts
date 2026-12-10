import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const page = readFileSync(new URL('../src/app/about-me/AboutMePage.tsx', import.meta.url), 'utf8');
const router = readFileSync(new URL('../src/router.tsx', import.meta.url), 'utf8');

test('the about me page only reads the published page', () => {
  assert.ok(page.includes('api\n      .aboutBlocks(name)'));
  for (const word of ['aboutDraft', 'saveAboutDraft', 'publishAbout', 'AboutEditor', "'@/shared-components/About'", 'onEditing', 'edit=']) {
    assert.ok(!page.includes(word), word);
  }
  assert.ok(page.includes('<PageView'));
});

test('the about me route stands outside the shell', () => {
  const at = router.indexOf("path: '/about-me/:name'");
  assert.ok(at > 0);
  assert.ok(at < router.indexOf('element: <Shell />'));
});

test('the about me page fills phones and takes 80% on desktop', () => {
  const main = page.slice(page.indexOf('<main className="'), page.indexOf('">', page.indexOf('<main className="')));
  assert.ok(main.includes('w-full'));
  assert.ok(main.includes('md:w-4/5'));
  assert.ok(!/max-w-/.test(main));
});
