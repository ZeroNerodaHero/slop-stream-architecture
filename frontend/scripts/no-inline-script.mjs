import { existsSync, readFileSync } from 'node:fs';

const pages = ['dist/index.html', 'dist/og-shell.html'].filter((page) => existsSync(page));
if (pages.length === 0) {
  console.error('no-inline-script: no built pages in dist/');
  process.exit(1);
}
const bad = [];
for (const page of pages) {
  const html = readFileSync(page, 'utf8');
  for (const tag of html.matchAll(/<script\b([^>]*)>/gi)) {
    const attrs = tag[1] ?? '';
    if (/\bsrc\s*=/i.test(attrs)) continue;
    if (/\btype\s*=\s*["']?application\/ld\+json/i.test(attrs)) continue;
    bad.push(`${page}: inline <script${attrs}>`);
  }
  for (const handler of html.matchAll(/<[a-z][^>]*\son[a-z]+\s*=/gi)) bad.push(`${page}: inline handler ${handler[0].slice(0, 80)}`);
  if (/javascript:/i.test(html)) bad.push(`${page}: javascript: url`);
}
if (bad.length > 0) {
  console.error(`no-inline-script: ${bad.length} inline script(s) a strict csp would block\n${bad.join('\n')}`);
  process.exit(1);
}
console.log(`no-inline-script: ${pages.length} page(s) clean`);
