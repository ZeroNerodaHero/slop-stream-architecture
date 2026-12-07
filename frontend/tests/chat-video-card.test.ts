import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { clockOf } from '../src/infra/chat-audio.ts';
import { FRAME_CLASS, frameOf, ratioOf, secondsOk } from '../src/infra/chat-video-card.ts';
import { videoOf } from '../src/infra/chat-video.ts';
import { fromWire } from '../src/infra/chat-wire.ts';
import { contrast, ownBubbleOf, PRESETS, toCssVars } from '../src/infra/theme.ts';

const read = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8');
const card = read('shared-components/ChatVideoPlayer.tsx');
const view = read('shared-components/MediaView.tsx');
const gallery = read('shared-components/MediaGallery.tsx');
const panel = read('shared-components/ChatPanel.tsx');
const line = read('shared-components/ChatLine.tsx');
const friend = read('shared-components/FriendChat.tsx');
const css = read('app/globals.css');
const ID = '6b1e0c3a-7c2d-4e5f-9a10-11b12c13d14e';
const POSTER = '7c2d0c3a-7c2d-4e5f-9a10-11b12c13d14e';

test('the frame follows the clip: vertical 220 at 9:16, square 240, landscape 360 at 16:9', () => {
  assert.equal(frameOf(ratioOf(1080, 1920)), 'tall');
  assert.equal(frameOf(ratioOf(720, 720)), 'square');
  assert.equal(frameOf(ratioOf(1000, 960)), 'square');
  assert.equal(frameOf(ratioOf(1920, 1080)), 'wide');
  assert.equal(frameOf(ratioOf(640, 480)), 'wide');
  assert.equal(frameOf(null), 'wide', 'unknown falls back to 16:9');
  assert.equal(FRAME_CLASS.tall, 'w-[220px] aspect-[9/16]');
  assert.equal(FRAME_CLASS.square, 'w-[240px] aspect-square');
  assert.equal(FRAME_CLASS.wide, 'w-[360px] aspect-video');
});

test('ratioOf refuses empty or broken sizes', () => {
  assert.equal(ratioOf(0, 100), null);
  assert.equal(ratioOf(100, undefined), null);
  assert.equal(ratioOf(Number.NaN, 100), null);
  assert.equal(ratioOf(200, 100), 2);
});

test('the length chip reads like a clock', () => {
  assert.equal(secondsOk(14.2), true);
  assert.equal(secondsOk(Number.POSITIVE_INFINITY), false);
  assert.equal(clockOf(14.2 * 1000), '0:14');
});

test('videoOf keeps the facts the api sends and drops bad ones', () => {
  assert.deepEqual(videoOf({ id: ID, poster: POSTER, duration_ms: 14200, width: 720, height: 1280, bytes: 2411724 }), {
    id: ID,
    poster: POSTER,
    duration_ms: 14200,
    width: 720,
    height: 1280,
    bytes: 2411724
  });
  assert.deepEqual(videoOf({ id: ID, poster: POSTER }), { id: ID, poster: POSTER }, 'an old line has no facts');
  assert.deepEqual(videoOf({ id: ID, poster: POSTER, duration_ms: -1, width: 'x', height: null, bytes: 0 }), { id: ID, poster: POSTER });
  assert.equal(videoOf({ id: ID }), null);
  const wired = fromWire({
    id: '1-0',
    from: 'a',
    text: '',
    streamer: false,
    verified: true,
    at: 1,
    video: { id: ID, poster: POSTER, width: 720, height: 1280 }
  } as Parameters<typeof fromWire>[0]);
  assert.equal(wired.video?.width, 720);
});

test('the card uses the api size first, then the poster, and reads the length only for old rows', () => {
  assert.ok(card.includes('ratioOf(video.width, video.height) ?? posterRatio'));
  assert.ok(card.includes('video.duration_ms ? video.duration_ms / 1000 : null'));
  assert.ok(!card.includes('bytes=0-0'), 'no 1-byte size request');
  assert.ok(!/\bcontrols\b/.test(card) && !/<video\b/.test(card), 'a poster, not a native player');
  assert.ok(card.includes('<BlurredPicture'), 'blurred sides, not black bars');
  assert.ok(card.includes("!flush && 'mt-1 rounded-card'"), 'flush in a bubble, its own card in block');
});

test('media sits flush inside the bubble with the caption under it', () => {
  assert.match(line, /<MediaFlush>\s*<span data-bubble-media/);
  assert.ok(line.includes("media ? 'w-fit overflow-hidden' : 'px-2.5 py-[3px]'"));
  assert.ok(line.includes('data-bubble-caption className="flex w-0 min-w-full flex-col px-2.5 py-[3px]"'), 'the caption wraps to the media width');
  assert.ok(panel.includes('media={') && friend.includes('media={'), 'group chat and dms both pass media');
  assert.ok(panel.includes("'grid w-[240px] max-w-full gap-0.5'") && panel.includes("'grid-cols-2'"), 'pictures are 240 wide, two columns when many');
  assert.ok(panel.includes("'block max-h-[320px] min-h-px w-full object-cover'"));
  assert.ok(panel.includes("'block h-full w-full object-cover'"));
});

test('media with no words or embeds is a bordered frame with no fill and no caption strip', () => {
  assert.ok(line.includes('const lone = !!media && !said && !pictures && !quote;'));
  assert.ok(line.includes("!lone && 'bubble:border-0'"));
  assert.ok(line.includes("lone ? 'border-primaryStroke' : mine ? OWN_BUBBLE : 'border-primaryStroke bg-backgroundTertiary'"));
  assert.ok(line.includes('{lone && named && '), 'the name sits above the frame');
  assert.ok(panel.includes('line.audio || line.text || line.embed ? ('), 'no empty caption for bare media');
  assert.ok(friend.includes('line.audio || text || line.embed ? ('), 'no empty caption for bare media');
});

test('own bubbles are a solid fill with white text and white links', () => {
  assert.ok(line.includes("'border-ownBubble bg-ownBubble text-white"));
  assert.ok(line.includes('[&_[data-bubble-words]_a]:text-white [&_[data-bubble-words]_a]:underline'));
});

test('white on the own fill passes AA in every preset', () => {
  for (const [name, palette] of Object.entries(PRESETS)) {
    const fill = ownBubbleOf(palette);
    assert.ok(contrast([255, 255, 255], fill) >= 4.5, `${name}: ${contrast([255, 255, 255], fill).toFixed(2)}`);
    assert.equal(toCssVars(palette)['--own-bubble'], fill.join(' '));
  }
  assert.ok(css.includes(`--own-bubble: ${ownBubbleOf(PRESETS.dark).join(' ')};`), 'the css default is the dark fill');
  assert.deepEqual(ownBubbleOf(PRESETS.paper), PRESETS.paper.primaryColor, 'a preset that passes keeps its accent');
});

test('the viewer plays video with our controls and steps through the clicked message', () => {
  assert.ok(!/\bcontrols\b/.test(view.replace(/data-media-controls|VideoControls/g, '')), 'no native controls');
  for (const id of ['chat-video-play', 'chat-video-scrub', 'chat-video-now', 'chat-video-length', 'chat-video-mute', 'chat-media-download', 'chat-media-sender']) {
    assert.ok(view.includes(`"${id}"`), id);
  }
  assert.ok(view.includes('showModal()'));
  assert.ok(panel.includes('<MediaGallery line={line}>') && friend.includes('<MediaGallery line={'));
  assert.ok(gallery.includes('stepIn(items, cur.key, by)'));
  assert.ok(!panel.includes('function PictureView'));
});

test('house rules hold in the new files', () => {
  for (const src of [
    card,
    view,
    gallery,
    read('infra/media-download.ts'),
    read('infra/media-save.ts'),
    read('infra/media-gallery.ts'),
    read('shared-components/media-context.tsx')
  ]) {
    assert.ok(!/^\s*\/\/|\/\*|\{\/\*/m.test(src), 'no comments');
    assert.ok(!/\btitle=/.test(src), 'tooltips, not title');
    assert.ok(!/shadow-|\bring-/.test(src), 'no shadow or ring');
    assert.ok(!/\bz-\[?\d/.test(src) && !/zIndex/.test(src), 'no hardcoded z-index');
    assert.ok(!/<select\b/.test(src), 'no native select');
  }
});
