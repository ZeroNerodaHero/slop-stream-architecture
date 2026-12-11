import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const root = join(import.meta.dirname, '../src');
const files = (readdirSync(root, { recursive: true }) as string[]).filter((f) => f.endsWith('.tsx'));
const pattern = /\{\s*!?[\w.?]*(error|err|saved|copied|said|notice|status|note|failed|fault|problem)\w*\s*&&\s*\(?\s*<(p|span)\b/gi;

test('warns on conditional notice text rendered inline', () => {
  const hits: string[] = [];
  for (const f of files) {
    const s = readFileSync(join(root, f), 'utf8');
    for (const m of s.matchAll(pattern)) hits.push(`${f}:${s.slice(0, m.index).split('\n').length}`);
  }
  if (hits.length) console.warn(`layout-stability: ${hits.length} conditional notice lines, see .cursor/rules/layout-stability.mdc\n${hits.join('\n')}`);
});
