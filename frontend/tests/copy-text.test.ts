import assert from 'node:assert/strict';
import { test } from 'node:test';

import { copyText } from '../src/infra/copy-text.ts';

function fakeDocument(works: boolean) {
  const added: { value: string; removed: boolean }[] = [];
  const doc = {
    activeElement: null,
    body: {
      appendChild(el: { value: string; removed: boolean }) {
        added.push(el);
      }
    },
    createElement() {
      const el = {
        value: '',
        removed: false,
        style: {} as Record<string, string>,
        setAttribute() {},
        focus() {},
        select() {},
        setSelectionRange() {},
        remove() {
          el.removed = true;
        }
      };
      return el;
    },
    execCommand(cmd: string) {
      return works && cmd === 'copy';
    }
  };
  return { doc: doc as unknown as Document, added };
}

test('the clipboard api is used first and is called before any await', async () => {
  const seen: string[] = [];
  const { doc, added } = fakeDocument(true);
  const done = copyText('hi', { clipboard: { writeText: (t: string) => (seen.push(t), Promise.resolve()) }, document: doc });
  assert.deepEqual(seen, ['hi']);
  assert.equal(await done, true);
  assert.equal(added.length, 0);
});

test('a refused clipboard falls back to a hidden textarea', async () => {
  const { doc, added } = fakeDocument(true);
  const ok = await copyText('hello', { clipboard: { writeText: () => Promise.reject(new Error('no')) }, document: doc });
  assert.equal(ok, true);
  assert.equal(added.length, 1);
  assert.equal(added[0]?.value, 'hello');
  assert.equal(added[0]?.removed, true);
});

test('no clipboard api copies by command right away', async () => {
  const { doc, added } = fakeDocument(true);
  const done = copyText('x', { clipboard: null, document: doc });
  assert.equal(added.length, 1);
  assert.equal(await done, true);
});

test('a clipboard that throws falls back too', async () => {
  const { doc } = fakeDocument(true);
  const ok = await copyText('x', {
    clipboard: {
      writeText: () => {
        throw new Error('blocked');
      }
    },
    document: doc
  });
  assert.equal(ok, true);
});

test('when both ways fail it says so', async () => {
  const { doc } = fakeDocument(false);
  assert.equal(await copyText('x', { clipboard: { writeText: () => Promise.reject(new Error('no')) }, document: doc }), false);
  assert.equal(await copyText('x', { clipboard: null, document: null }), false);
});
