import assert from 'node:assert/strict';
import { test } from 'node:test';

import { CARD_W, cardWidth, groupTitle, memberWords, placeCard } from '../src/shared-components/group-card.ts';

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

test('the card is 340 wide at every desktop width and only clamps on tiny screens', () => {
  for (const vw of [1036, 1280, 1920, 2560, 400]) assert.equal(cardWidth(vw), CARD_W);
  assert.equal(cardWidth(320), 304);
});

const badge = (left: number, top: number) => ({ left, top, right: left + 40, bottom: top + 16 });
const inside = (spot: { left: number; top: number }, vw: number, vh: number, h: number, w = CARD_W) =>
  spot.left >= 4 && spot.left + w <= vw - 4 && spot.top >= 4 && spot.top + h <= vh - 4;
const overlaps = (spot: { left: number; top: number }, r: { left: number; top: number; right: number; bottom: number }, h: number, w = CARD_W) =>
  spot.left < r.right && spot.left + w > r.left && spot.top < r.bottom && spot.top + h > r.top;

test('in chat the card sits left of the panel, centred on the badge', () => {
  const panel = { left: 900, top: 0, right: 1240, bottom: 800 };
  const spot = placeCard({ badge: badge(912, 400), panel, h: 200, vw: 1280, vh: 800 });
  assert.deepEqual(spot, { left: 900 - 8 - CARD_W, top: 308 });
});

test('the card is clamped inside the window vertically', () => {
  const panel = { left: 900, top: 0, right: 1240, bottom: 800 };
  assert.equal(placeCard({ badge: badge(912, 2), panel, h: 200, vw: 1280, vh: 800 }).top, 4);
  assert.equal(placeCard({ badge: badge(912, 790), panel, h: 200, vw: 1280, vh: 800 }).top, 596);
});

test('chat on the left falls back to the right of the panel', () => {
  const panel = { left: 0, top: 0, right: 340, bottom: 800 };
  assert.equal(placeCard({ badge: badge(12, 400), panel, h: 200, vw: 1280, vh: 800 }).left, 348);
});

test('a wide group-room chat on desktop puts the card beside the badge, never the phone layout', () => {
  for (const [vw, vh] of [[1036, 760], [1280, 800], [1920, 1080]]) {
    const panel = { left: 300, top: 80, right: vw - 280, bottom: vh - 20 };
    const b = badge(380, 400);
    const spot = placeCard({ badge: b, panel, h: 202, vw, vh });
    assert.equal(spot.left, b.right + 8, `vw ${vw}`);
    assert.ok(inside(spot, vw, vh, 202));
    assert.ok(!overlaps(spot, b, 202));
  }
});

test('off chat the card opens beside the badge, never over it', () => {
  const b = badge(100, 300);
  assert.equal(placeCard({ badge: b, panel: null, h: 200, vw: 1280, vh: 800 }).left, b.right + 8);
  const edge = badge(1200, 300);
  const left = placeCard({ badge: edge, panel: null, h: 200, vw: 1280, vh: 800 });
  assert.equal(left.left, edge.left - 8 - CARD_W);
  assert.ok(!overlaps(left, edge, 200));
});

test('in the profile popup the card opens outside the popup on a wide screen', () => {
  const popup = { left: 600, top: 86, right: 1320, bottom: 560 };
  const b = badge(700, 160);
  const spot = placeCard({ badge: b, panel: popup, h: 202, vw: 1920, vh: 1080 });
  assert.equal(spot.left, 600 - 8 - CARD_W);
  assert.ok(!overlaps(spot, popup, 202));
});

test('in the profile popup at 1280 the card goes under the popup when the sides are too narrow', () => {
  const popup = { left: 280, top: 64, right: 1000, bottom: 500 };
  const b = badge(380, 140);
  const spot = placeCard({ badge: b, panel: popup, h: 202, vw: 1280, vh: 800 });
  assert.deepEqual(spot, { left: 380, top: 508 });
  assert.ok(!overlaps(spot, popup, 202));
  assert.ok(inside(spot, 1280, 800, 202));
});

test('on a phone with no side room it opens below the line at 340, not stretched', () => {
  const panel = { left: 0, top: 300, right: 390, bottom: 844 };
  const b = badge(90, 400);
  const row = { left: 0, top: 396, right: 390, bottom: 440 };
  const spot = placeCard({ badge: b, row, panel, h: 220, vw: 390, vh: 844 });
  assert.deepEqual(spot, { left: 42, top: 448 });
  assert.ok(inside(spot, 390, 844, 220));
});

test('on a phone near the bottom it opens above the line instead', () => {
  const b = badge(12, 700);
  const row = { left: 0, top: 696, right: 390, bottom: 740 };
  const spot = placeCard({ badge: b, row, panel: null, h: 220, vw: 390, vh: 844 });
  assert.deepEqual(spot, { left: 12, top: 696 - 8 - 220 });
});
