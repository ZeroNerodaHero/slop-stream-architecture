import assert from 'node:assert/strict';
import { test } from 'node:test';

import { chatSize } from '../src/infra/picture.ts';

test('a chat picture keeps its full size', () => {
  assert.deepEqual(chatSize(4032, 3024), { width: 4032, height: 3024 });
  assert.deepEqual(chatSize(1170, 2532), { width: 1170, height: 2532 });
  assert.deepEqual(chatSize(640, 240), { width: 640, height: 240 });
});

test('a chat picture past 4096 px a side only comes down to fit the api', () => {
  assert.deepEqual(chatSize(5712, 4284), { width: 4096, height: 3072 });
  assert.deepEqual(chatSize(3000, 8192), { width: 1500, height: 4096 });
});
