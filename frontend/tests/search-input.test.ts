import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { test } from 'node:test';

const SRC = join(import.meta.dirname, '../src');
const read = (path: string) => readFileSync(join(SRC, path), 'utf8');
const field = read('shared-components/SearchInput.tsx');

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return path.endsWith('.tsx') ? [relative(SRC, path)] : [];
  });
}

test('the one search field: glass on the left, one word, the shared box', () => {
  assert.match(field, /<RiSearchLine aria-hidden size=\{16\}/);
  assert.match(field, /SEARCH_ICON = 'pointer-events-none absolute/);
  assert.match(field, /left-\[9px\]/);
  assert.match(field, /pl-9 pr-1 max-md:pl-10/);
  assert.match(field, /placeholder=\{bare \? undefined : 'search'\}/);
  assert.match(field, /type="search"/);
  assert.match(field, /rounded-control border border-primaryStroke/);
  assert.match(field, /focus-within:border-primaryBlue/);
  assert.match(field, /min-h-8/);
  assert.match(field, /text-sm/);
  assert.match(field, /search-cancel-button\]:appearance-none/);
});

test('the clear button is boxed, named by a tooltip, and only presses', () => {
  assert.match(field, /<Tooltip content="clear">/);
  assert.match(field, /aria-label="clear"/);
  assert.match(field, /type="button"/);
  assert.match(field, /active:scale-\[0\.97\]/);
  assert.match(field, /border border-transparent/);
  assert.doesNotMatch(field, /title=/);
  assert.doesNotMatch(field, /\bshadow\b|shadow-|\bring\b|ring-/);
  assert.doesNotMatch(field, /\/\/|\/\*/);
});

test('every search box on the site is the shared field', () => {
  const callers = ['app/explore/ExplorePage.tsx', 'shared-components/Friends.tsx', 'shared-components/ModTab.tsx', 'shared-components/ChatSearch.tsx'];
  for (const path of callers) assert.match(read(path), /<SearchInput\b/, path);
  for (const path of sources(SRC)) {
    if (path === 'shared-components/SearchInput.tsx') continue;
    const src = read(path);
    assert.doesNotMatch(src, /placeholder=\{?["'`][^"'`]*search/, path);
    assert.doesNotMatch(src, /type=["']search["']/, path);
    assert.doesNotMatch(src, /<RiSearchLine[^>]*absolute/, path);
  }
});

test('the group room and the direct message window share the chip field', () => {
  const room = read('app/explore/ServerRoom.tsx');
  const dm = read('shared-components/FriendChat.tsx');
  const chat = read('shared-components/ChatSearch.tsx');
  assert.match(room, /<SearchField\s+id="group-search"/);
  assert.match(dm, /<SearchField\s+id="friend-chat-search"/);
  assert.doesNotMatch(room, /group-search-go/);
  assert.match(chat, /chips=\{search\.chips\.map/);
  assert.match(chat, /bare=\{search\.chips\.length > 0\}/);
  assert.match(chat, /onClear=\{\(\) => search\.setQuery\(''\)\}/);
});

test('the sidebar keeps its folded rail and its mirrored side', () => {
  const friends = read('shared-components/Friends.tsx');
  assert.match(friends, /folded=\{!open\}/);
  assert.match(friends, /mirrored=\{mirrored\}/);
  assert.match(field, /right-\[9px\]/);
  assert.match(field, /folded && 'min-w-0 text-transparent placeholder:text-transparent'/);
});
