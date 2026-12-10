import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const read = (path: string) => readFileSync(join(import.meta.dirname, '../src', path), 'utf8');
const about = read('shared-components/About.tsx');
const editor = read('shared-components/about/AboutEditor.tsx');
const watch = read('app/watch/WatchPage.tsx');

test('the draft card row is gone', () => {
  assert.doesNotMatch(about, /about-draft-bar|about-draft-edit|draft not published|draftBar/);
  assert.match(about, /onPending\?\.\(Boolean\(d\.changed\)\)/);
  assert.match(about, /onPending\?\.\(left\)/);
});

test('the draft chip sits after redo on every width and keeps its space when hidden', () => {
  assert.match(editor, /const barStart = \(\s*<>\s*\{tools\}\s*\{draftChip\}\s*<\/>/);
  assert.match(editor, /id="about-draft" role="status"/);
  assert.match(editor, /!sayNow && 'invisible'/);
  assert.match(editor, /size-2 shrink-0 rounded-control bg-amber-400/);
  assert.match(editor, /changed \? 'draft' : ''/);
  assert.doesNotMatch(editor, /not published yet|max-lg:sr-only/);
});

test('done keeps one width when it turns into publish', () => {
  assert.equal(editor.match(/min-w-\[4\.75rem\]/g)?.length, 2);
});

test('only the owner edit button gets the draft dot', () => {
  assert.match(watch, /const \[aboutPending, setAboutPending\] = useState\(false\);/);
  assert.equal(watch.match(/onPending=\{setAboutPending\}/g)?.length, 2);
  assert.match(watch, /const draftDot = aboutPending && <span id="about-edit-draft" aria-hidden className="absolute -right-1 -top-1 size-2\.5 rounded-control border-2 border-background bg-amber-400" \/>;/);
  assert.equal(watch.match(/\{draftDot\}/g)?.length, 2);
  assert.equal(watch.match(/aria-label=\{editLabel\}/g)?.length, 2);
  assert.match(watch, /'edit about · draft'/);
  assert.match(watch, /'edit about, draft waiting'/);
});
