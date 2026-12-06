import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { clockOf } from '../src/infra/chat-audio.ts';
import { bytesFromRange, isTall, ratioOf, secondsOk, sizeWords, WIDE } from '../src/infra/chat-video-card.ts';

const card = readFileSync(new URL('../src/shared-components/ChatVideoPlayer.tsx', import.meta.url), 'utf8');
const view = readFileSync(new URL('../src/shared-components/MediaView.tsx', import.meta.url), 'utf8');
const panel = readFileSync(new URL('../src/shared-components/ChatPanel.tsx', import.meta.url), 'utf8');
const embeds = readFileSync(new URL('../src/shared-components/ChatEmbeds.tsx', import.meta.url), 'utf8');

test('vertical and square videos get the capped frame, landscape stays wide', () => {
  assert.equal(isTall(ratioOf(1080, 1920)), true);
  assert.equal(isTall(ratioOf(720, 720)), true);
  assert.equal(isTall(ratioOf(1920, 1080)), false);
  assert.equal(isTall(ratioOf(640, 480)), false);
  assert.equal(isTall(null), false, 'unknown ratio falls back to 16:9');
  assert.equal(isTall(Number.NaN), false);
  assert.ok(Math.abs(WIDE - 16 / 9) < 1e-9);
});

test('ratioOf refuses empty or broken sizes', () => {
  assert.equal(ratioOf(0, 100), null);
  assert.equal(ratioOf(100, 0), null);
  assert.equal(ratioOf(Number.NaN, 100), null);
  assert.equal(ratioOf(200, 100), 2);
});

test('bytesFromRange reads the full length out of content-range', () => {
  assert.equal(bytesFromRange('bytes 0-0/2411724'), 2411724);
  assert.equal(bytesFromRange('bytes */812'), 812);
  assert.equal(bytesFromRange('bytes 0-0/*'), null);
  assert.equal(bytesFromRange(''), null);
  assert.equal(bytesFromRange(null), null);
  assert.equal(bytesFromRange('bytes 0-0/0'), null);
});

test('sizeWords is short and lowercase', () => {
  assert.equal(sizeWords(512), '512 b');
  assert.equal(sizeWords(200 * 1024), '200 kb');
  assert.equal(sizeWords(2.4 * 1024 * 1024), '2.4 mb');
  assert.equal(sizeWords(10 * 1024 * 1024), '10 mb');
  assert.equal(sizeWords(0), null);
  assert.equal(sizeWords(null), null);
  assert.equal(sizeWords(Number.POSITIVE_INFINITY), null);
});

test('the length chip reads like a clock', () => {
  assert.equal(secondsOk(14.2), true);
  assert.equal(secondsOk(Number.POSITIVE_INFINITY), false);
  assert.equal(secondsOk(0), false);
  assert.equal(clockOf(14.2 * 1000), '0:14');
  assert.equal(clockOf(30 * 1000), '0:30');
});

test('the chat video card has no native controls and opens the media view', () => {
  assert.ok(!/\bcontrols\b/.test(card), 'no native controls on the thumbnail');
  assert.ok(!/<video\b/.test(card), 'the card shows the poster, not a video element');
  assert.ok(card.includes('<MediaView'), 'play opens the in-app viewer');
  assert.ok(card.includes('w-[28rem]') && embeds.includes("'w-[28rem]'"), 'same width as the youtube embed card');
  assert.ok(card.includes('rounded-card border border-primaryStroke bg-backgroundSecondary'), 'same card look as the embed');
  assert.ok(card.includes('max-h-[22.5rem]'), 'vertical videos are capped at 360px');
  assert.ok(card.includes('<BlurredPicture'), 'the sides are the blurred poster, not black bars');
  assert.ok(!/\btitle=/.test(card) && !/\btitle=/.test(view), 'tooltips, not title');
  assert.ok(!/shadow|ring-/.test(card + view), 'no box-shadow or ring');
  assert.ok(!/z-\[?\d/.test(card + view), 'no hardcoded z-index');
});

test('the media view plays videos with controls and keeps pictures', () => {
  assert.match(view, /<video[\s\S]*?controls[\s\S]*?autoPlay[\s\S]*?playsInline/);
  assert.ok(view.includes('showModal()'), 'opens in the top layer');
  assert.ok(panel.includes('<MediaView'), 'pictures open in the same viewer');
  assert.ok(!panel.includes('function PictureView'), 'the old picture viewer is gone');
});

test('no code comments in the new files', () => {
  for (const src of [card, view, readFileSync(new URL('../src/infra/chat-video-card.ts', import.meta.url), 'utf8')]) {
    assert.ok(!/^\s*\/\/|\/\*|\{\/\*/m.test(src));
  }
});
