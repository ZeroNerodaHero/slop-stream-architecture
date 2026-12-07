import assert from 'node:assert/strict';
import { test } from 'node:test';

import { AVATAR_SIZE, REGION_MAP } from '../src/shared-components/avatar-data.ts';
import { BURY_PATHS, HAND_PATHS } from '../src/shared-components/bury-paths.ts';
import { isMascot, MASCOT_WORDS, mascotOf, mascotPreview, mascotSaid } from '../src/infra/mascot.ts';

function paint(d: string, size: number, key: string, into: string[]) {
  for (const [, x, y, w] of d.matchAll(/M(\d+) (\d+)h(\d+)v1h-\d+z/g)) {
    for (let i = 0; i < Number(w); i++) {
      const at = Number(y) * size + Number(x) + i;
      assert.equal(into[at], '6', `pixel ${at} is painted once`);
      into[at] = key;
    }
  }
}

test('the wave mascot is the default avatar, pixel for pixel', () => {
  const grid = Array.from({ length: AVATAR_SIZE * AVATAR_SIZE }, () => '6');
  const keys = { outline: '0', skin: '1', hair: '2', white: '3', bow: '4', clothes: '5' } as const;
  for (const [name, key] of Object.entries(keys)) paint(BURY_PATHS[name as keyof typeof keys], AVATAR_SIZE, key, grid);
  assert.equal(grid.join(''), REGION_MAP);
});

test('the hand is an outlined pixel paw that fits its 13 by 16 box', () => {
  const grid = Array.from({ length: 13 * 16 }, () => '6');
  paint(HAND_PATHS.outline, 13, '0', grid);
  paint(HAND_PATHS.skin, 13, '1', grid);
  assert.ok(grid.filter((c) => c === '1').length > 60);
  assert.ok(grid.slice(15 * 13).includes('0'));
});

test('only a known mascot draws, anything else stays words', () => {
  assert.ok(isMascot('wave'));
  for (const no of ['heart', 'Wave', '', null, 3]) assert.equal(isMascot(no), false);
  assert.deepEqual(mascotOf('mascot', 'wave'), { kind: 'mascot', mascot: 'wave' });
  assert.deepEqual(mascotOf('mascot', 'heart'), { kind: 'mascot', mascot: 'heart' });
  assert.equal(mascotOf('mascot', ''), null);
  assert.equal(mascotOf(undefined, 'wave'), null);
  assert.equal(mascotOf('text', 'wave'), null);
});

test('a wave reads as who waved', () => {
  assert.equal(mascotSaid('ann', 'billy', 'waved'), 'ann waved');
  assert.equal(mascotSaid('billy', 'billy', 'waved'), 'you waved');
  assert.equal(mascotSaid('ann', 'billy', ''), `ann ${MASCOT_WORDS}`);
  assert.equal(mascotPreview('ann', 'billy', 'waved'), 'waved', 'the row already names who');
  assert.equal(mascotPreview('billy', 'billy', 'waved'), 'you waved');
});
