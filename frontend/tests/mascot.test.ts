import assert from 'node:assert/strict';
import { test } from 'node:test';

import { AVATAR_SIZE, REGION_MAP } from '../src/shared-components/avatar-data.ts';
import { type ArtNode, MOOD_ART, MOOD_BODY } from '../src/shared-components/mood-art.ts';
import { isMascot, MASCOT_WORDS, MASCOTS, mascotOf, mascotPreview, mascotSaid, MOODS, MOOD_WORDS, wordsOf } from '../src/infra/mascot.ts';

function pixels(d: string): [number, number][] {
  const out: [number, number][] = [];
  for (const [, x, y, w] of d.matchAll(/M(-?\d+) (-?\d+)h(\d+)v1h-\d+z/g)) for (let i = 0; i < Number(w); i++) out.push([Number(x) + i, Number(y)]);
  return out;
}

test('the mood body is the default avatar with the eyes left to each mood', { skip: AVATAR_SIZE !== 128 && 'the moods are still drawn on the 128 grid' }, () => {
  const keys = { outline: '0', skin: '1', hair: '2', white: '3', bow: '4', clothes: '5' } as const;
  const seen = new Set<number>();
  for (const [name, key] of Object.entries(keys)) {
    for (const [x, y] of pixels(MOOD_BODY[name as keyof typeof keys])) {
      const at = y * AVATAR_SIZE + x;
      assert.ok(!seen.has(at), `pixel ${at} is painted once`);
      seen.add(at);
      if (REGION_MAP[at] !== key) assert.ok(key === '1' && (REGION_MAP[at] === '0' || REGION_MAP[at] === '3'), `${name} at ${x},${y} is ${REGION_MAP[at]}`);
    }
  }
  const missing = [...REGION_MAP].flatMap((c, at) => (c !== '6' && !seen.has(at) ? [at] : []));
  for (const at of missing) {
    const x = at % AVATAR_SIZE, y = Math.floor(at / AVATAR_SIZE);
    assert.ok((x >= 50 && x <= 104 && y >= 56 && y <= 77), `only eye pixels are left out, not ${x},${y}`);
  }
});

test('every mascot has a face and particles, and only real paths', () => {
  const walk = (nodes: readonly ArtNode[]): number => nodes.reduce((n, node) => n + ('k' in node ? walk(node.k) : (assert.match(node[1], /^(M-?\d+ -?\d+h\d+v1h-\d+z)+$/), 1)), 0);
  for (const key of MASCOTS) {
    assert.ok(walk(MOOD_ART[key].face) > 0, `${key} face`);
    assert.ok(walk(MOOD_ART[key].fx) > 0, `${key} particles`);
  }
  assert.deepEqual(Object.keys(MOOD_ART).sort(), [...MASCOTS].sort());
});

test('the picker has nine moods in order and no wave', () => {
  assert.deepEqual([...MOODS], ['heart', 'angry', 'cry', 'laugh', 'shock', 'sleepy', 'starry', 'ok', 'peace']);
  assert.ok(!(MOODS as readonly string[]).includes('wave'));
});

test('only a known mascot draws, anything else stays words', () => {
  for (const key of MASCOTS) assert.ok(isMascot(key));
  for (const no of ['bye', 'Wave', '', null, 3]) assert.equal(isMascot(no), false);
  assert.deepEqual(mascotOf('mascot', 'wave'), { kind: 'mascot', mascot: 'wave' });
  assert.deepEqual(mascotOf('mascot', 'bye'), { kind: 'mascot', mascot: 'bye' });
  assert.equal(mascotOf('mascot', ''), null);
  assert.equal(mascotOf(undefined, 'wave'), null);
  assert.equal(mascotOf('text', 'wave'), null);
});

test('a wave and a mood read as who did it', () => {
  assert.equal(wordsOf('wave'), MASCOT_WORDS);
  assert.equal(wordsOf('heart'), MOOD_WORDS);
  assert.equal(mascotSaid('ann', 'billy', 'waved'), 'ann waved');
  assert.equal(mascotSaid('billy', 'billy', 'waved'), 'you waved');
  assert.equal(mascotSaid('ann', 'billy', 'sent a mood'), 'ann sent a mood');
  assert.equal(mascotSaid('ann', 'billy', ''), `ann ${MASCOT_WORDS}`);
  assert.equal(mascotPreview('ann', 'billy', 'waved'), 'waved', 'the row already names who');
  assert.equal(mascotPreview('billy', 'billy', 'sent a mood'), 'you sent a mood');
});
