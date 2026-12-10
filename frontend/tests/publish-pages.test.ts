import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = join(dirname(fileURLToPath(import.meta.url)), '..', 'publish-pages.sh');

function build(root: string, name: string, assets: string[]): string {
  const dist = join(root, `dist-${name}`);
  mkdirSync(join(dist, 'assets'), { recursive: true });
  writeFileSync(join(dist, 'index.html'), `<script src="/assets/${assets[0]}"></script>`);
  writeFileSync(join(dist, 'version.json'), `${JSON.stringify({ build: name })}\n`);
  writeFileSync(join(dist, `only-${name}.txt`), name);
  for (const asset of assets) writeFileSync(join(dist, 'assets', asset), asset);
  return dist;
}

function publish(srv: string, dist: string, keep?: number): void {
  const env = { ...process.env, PAGES_SRV: srv, PAGES_DIST: dist, ...(keep ? { PAGES_KEEP_RELEASES: String(keep) } : {}) };
  execFileSync('sh', [script], { env, stdio: 'pipe' });
}

function assets(srv: string): string[] {
  return readdirSync(join(srv, 'assets')).sort();
}

test('a deploy keeps the previous builds assets so open tabs still load their chunks', () => {
  const root = mkdtempSync(join(tmpdir(), 'pages-'));
  try {
    const srv = join(root, 'srv');
    mkdirSync(join(srv, 'assets'), { recursive: true });
    writeFileSync(join(srv, 'assets', 'live-old.js'), 'old');
    writeFileSync(join(srv, 'index.html'), 'old');
    publish(srv, build(root, 'b1', ['index-b1.js', 'About-b1.js', 'shared.js']));
    assert.deepEqual(assets(srv), ['About-b1.js', 'index-b1.js', 'live-old.js', 'shared.js']);
    publish(srv, build(root, 'b2', ['index-b2.js', 'About-b2.js', 'shared.js']));
    assert.deepEqual(assets(srv), ['About-b1.js', 'About-b2.js', 'index-b1.js', 'index-b2.js', 'live-old.js', 'shared.js']);
    assert.match(readFileSync(join(srv, 'index.html'), 'utf8'), /index-b2/);
    assert.equal(existsSync(join(srv, 'only-b1.txt')), false);
    assert.equal(existsSync(join(srv, 'only-b2.txt')), true);
    assert.equal(
      readdirSync(srv).some((f) => f.startsWith('.publish-')),
      false
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('only the last few deploys keep their assets, and the current build is never pruned', () => {
  const root = mkdtempSync(join(tmpdir(), 'pages-'));
  try {
    const srv = join(root, 'srv');
    mkdirSync(srv, { recursive: true });
    for (let i = 1; i <= 5; i++) publish(srv, build(root, `b${i}`, [`index-b${i}.js`, 'shared.js']), 5);
    assert.deepEqual(assets(srv), ['index-b1.js', 'index-b2.js', 'index-b3.js', 'index-b4.js', 'index-b5.js', 'shared.js']);
    publish(srv, build(root, 'b6', ['index-b6.js', 'shared.js']), 5);
    publish(srv, build(root, 'b7', ['index-b7.js', 'shared.js']), 5);
    assert.deepEqual(assets(srv), ['index-b3.js', 'index-b4.js', 'index-b5.js', 'index-b6.js', 'index-b7.js', 'shared.js']);
    assert.deepEqual(readdirSync(join(srv, '.releases')).sort(), ['3-b3', '4-b4', '5-b5', '6-b6', '7-b7']);
    publish(srv, build(root, 'b1', ['index-b1.js', 'shared.js']), 5);
    assert.deepEqual(assets(srv), ['index-b1.js', 'index-b4.js', 'index-b5.js', 'index-b6.js', 'index-b7.js', 'shared.js']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the current build survives a release list that was tampered with', () => {
  const root = mkdtempSync(join(tmpdir(), 'pages-'));
  try {
    const srv = join(root, 'srv');
    mkdirSync(join(srv, '.releases'), { recursive: true });
    for (let i = 1; i <= 20; i++) writeFileSync(join(srv, '.releases', `${900 + i}-future`), '');
    publish(srv, build(root, 'now', ['index-now.js']));
    assert.deepEqual(assets(srv), ['index-now.js']);
    assert.equal(readdirSync(join(srv, '.releases')).length, 20);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('twenty deploys are kept by default', () => {
  const root = mkdtempSync(join(tmpdir(), 'pages-'));
  try {
    const srv = join(root, 'srv');
    mkdirSync(srv, { recursive: true });
    for (let i = 1; i <= 21; i++) publish(srv, build(root, `b${i}`, [`index-b${i}.js`]));
    assert.equal(assets(srv).length, 20);
    assert.equal(assets(srv).includes('index-b1.js'), false);
    assert.equal(assets(srv).includes('index-b21.js'), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
