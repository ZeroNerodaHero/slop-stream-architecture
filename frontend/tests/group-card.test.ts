import assert from 'node:assert/strict';
import { test } from 'node:test';

import { CARD_W, groupTitle, memberWords, placeCard } from '../src/shared-components/group-card.ts';

test('the slug number never shows', () => {
  assert.equal(groupTitle({ name: 't4t-7236' }), 't4t');
  assert.equal(groupTitle({ name: 't4t-7236', title: null }), 't4t');
  assert.equal(groupTitle({ name: 't4t-7236', title: '' }), 't4t');
  assert.equal(groupTitle({ name: 'bunni-9264', title: 'bunni' }), 'bunni');
  assert.equal(groupTitle({ name: 'club-2024-0042', title: 'club 2024' }), 'club 2024');
  assert.equal(groupTitle({ name: 'club-2024-0042' }), 'club-2024');
  assert.equal(groupTitle({ name: 'bot' }), 'bot');
  assert.equal(groupTitle({ name: 'room101' }), 'room101');
  assert.equal(groupTitle({ name: '-12' }), '-12');
});

test('one member is singular', () => {
  assert.equal(memberWords(1), '1 member');
  assert.equal(memberWords(2), '2 members');
  assert.equal(memberWords(0), '0 members');
  assert.equal(memberWords(1500, '1.5k'), '1.5k members');
});

const badge = (left: number, top: number) => ({ left, top, right: left + 40, bottom: top + 16 });

test('in chat the card sits left of the panel, centred on the badge', () => {
  const panel = { left: 900, top: 0, right: 1240, bottom: 800 };
  const spot = placeCard({ badge: badge(912, 400), panel, h: 200, vw: 1280, vh: 800 });
  assert.deepEqual(spot, { left: 900 - 8 - CARD_W, top: 308, width: null });
});

test('the card is clamped inside the window vertically', () => {
  const panel = { left: 900, top: 0, right: 1240, bottom: 800 };
  assert.equal(placeCard({ badge: badge(912, 2), panel, h: 200, vw: 1280, vh: 800 }).top, 4);
  assert.equal(placeCard({ badge: badge(912, 790), panel, h: 200, vw: 1280, vh: 800 }).top, 596);
});

test('chat on the left falls back to the right of the panel', () => {
  const panel = { left: 0, top: 0, right: 340, bottom: 800 };
  const spot = placeCard({ badge: badge(12, 400), panel, h: 200, vw: 1280, vh: 800 });
  assert.equal(spot.left, 348);
  assert.equal(spot.width, null);
});

test('off chat the card opens beside the badge, never over it', () => {
  const b = badge(100, 300);
  const right = placeCard({ badge: b, panel: null, h: 200, vw: 1280, vh: 800 });
  assert.equal(right.left, b.right + 8);
  const edge = badge(1200, 300);
  const left = placeCard({ badge: edge, panel: null, h: 200, vw: 1280, vh: 800 });
  assert.equal(left.left, edge.left - 8 - CARD_W);
  assert.ok(left.left + CARD_W <= edge.left);
});

test('on a phone with no side room it opens below, full width minus 16', () => {
  const panel = { left: 0, top: 300, right: 390, bottom: 844 };
  const b = badge(12, 400);
  const spot = placeCard({ badge: b, panel, h: 220, vw: 390, vh: 844 });
  assert.deepEqual(spot, { left: 8, top: b.bottom + 8, width: 374 });
});

test('on a phone near the bottom it opens above the badge row instead', () => {
  const b = badge(12, 780);
  const spot = placeCard({ badge: b, panel: null, h: 220, vw: 390, vh: 844 });
  assert.equal(spot.top, b.top - 8 - 220);
  assert.ok(spot.top + 220 <= b.top);
});

test('on a phone it clears the whole chat line, not just the badge', () => {
  const b = badge(60, 400);
  const row = { left: 0, top: 396, right: 390, bottom: 440 };
  const spot = placeCard({ badge: b, row, panel: null, h: 220, vw: 390, vh: 844 });
  assert.equal(spot.top, 448);
  const low = placeCard({ badge: badge(60, 700), row: { left: 0, top: 696, right: 390, bottom: 740 }, panel: null, h: 220, vw: 390, vh: 844 });
  assert.equal(low.top, 696 - 8 - 220);
});
