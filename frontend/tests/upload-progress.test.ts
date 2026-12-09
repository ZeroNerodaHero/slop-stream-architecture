import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  bucketLevel,
  creep,
  CREEP_MS,
  CREEP_TO,
  forward,
  ringCap,
  ringDash,
  ringRadius,
  SENT_SHARE,
  sentAfter,
  shownProgress,
  trackUpload,
  UPLOAD_FAILED,
  uploadBusy,
  uploadError,
  type UploadState,
  uploadSlot
} from '../src/infra/upload.ts';

const read = (path: string) => readFileSync(join(import.meta.dirname, '../src', path), 'utf8');

test('bytes fill the first 90 percent and a response finishes it', () => {
  assert.equal(shownProgress('up', 0), 0);
  assert.equal(shownProgress('up', 0.5), 0.45);
  assert.equal(shownProgress('up', 2), SENT_SHARE);
  assert.equal(shownProgress('up', -1), 0);
  assert.equal(shownProgress('ok', 0.2), 1);
  assert.equal(shownProgress('fail', 0.2), 1);
  assert.equal(shownProgress('done', 0), 1);
});

test('all bytes sent creeps from 90 to 95 percent over 3 seconds, easing out', () => {
  assert.equal(shownProgress('up', 1, 0), SENT_SHARE);
  assert.equal(shownProgress('up', 1, CREEP_MS), CREEP_TO);
  assert.equal(shownProgress('up', 1, CREEP_MS * 4), CREEP_TO);
  const half = shownProgress('up', 1, CREEP_MS / 2);
  assert.ok(half > (SENT_SHARE + CREEP_TO) / 2 && half < CREEP_TO);
  assert.equal(creep(0), 0);
  assert.equal(creep(CREEP_MS), 1);
  assert.equal(creep(-50), 0);
  let last = 0;
  for (let ms = 0; ms <= CREEP_MS; ms += 100) {
    assert.ok(creep(ms) >= last);
    last = creep(ms);
  }
});

test('shown progress never goes backwards', () => {
  assert.equal(forward(0.6, 0.4), 0.6);
  assert.equal(forward(0.4, 0.6), 0.6);
  const s: UploadState = { id: 1, previewUrl: null, sent: 0.7, phase: 'up' };
  assert.equal(sentAfter(s, 0.3, 5), s);
  assert.equal(sentAfter(s, 0.9, 5).sent, 0.9);
  assert.equal(sentAfter(s, 1, 5).fullAt, 5);
  assert.equal(sentAfter({ ...s, sent: 0.95, fullAt: 3 }, 1, 9).fullAt, 3);
  assert.equal(sentAfter({ ...s, phase: 'ok' }, 1, 5).sent, 0.7);
});

test('the ring follows the shape', () => {
  assert.equal(ringRadius('block', 'avatar', 4.5), '0px');
  assert.equal(ringRadius('soft', 'avatar', 4.5), 'calc(var(--r-avatar) + 4.5px)');
  assert.equal(ringRadius('bubble', 'avatar', 4.5), 'calc(var(--r-avatar) + 4.5px)');
  assert.equal(ringRadius('soft', 'card', 3), 'calc(var(--r-card) + 3px)');
  assert.equal(ringRadius('bubble', 'square', 3), '0px');
  assert.equal(ringCap('bubble'), 'round');
  assert.equal(ringCap('soft'), 'butt');
  assert.equal(ringCap('block'), 'butt');
  assert.equal(ringDash(0.42), '42 200');
  assert.equal(ringDash(1.5), '100 200');
});

test('the bucket level is the gray part left above', () => {
  assert.equal(bucketLevel(0), '100%');
  assert.equal(bucketLevel(0.25), '75%');
  assert.equal(bucketLevel(1), '0%');
});

test('an error with no words says upload failed', () => {
  assert.equal(uploadError(new Error('too big')), 'too big');
  assert.equal(uploadError(new Error('  ')), UPLOAD_FAILED);
  assert.equal(uploadError(null), UPLOAD_FAILED);
  assert.equal(uploadBusy(null), false);
  assert.equal(uploadBusy({ id: 1, previewUrl: null, sent: 1, phase: 'done' }), false);
  assert.equal(uploadBusy({ id: 1, previewUrl: null, sent: 0, phase: 'fail' }), true);
});

test('a tracked upload goes up, then ok, or fail with the reason', async () => {
  let state: UploadState | null = null;
  const write = (change: (s: UploadState | null) => UploadState | null) => {
    state = change(state);
  };
  const slot = uploadSlot();
  const out = await trackUpload(slot, write, null, async (onProgress) => {
    onProgress(0.5);
    assert.equal(state?.phase, 'up');
    assert.equal(state?.sent, 0.5);
    return 7;
  });
  assert.equal(out, 7);
  assert.equal((state as UploadState | null)?.phase, 'ok');
  const failed = await trackUpload(slot, write, null, async () => {
    throw new Error('that picture was flagged');
  });
  assert.equal(failed, null);
  assert.equal((state as UploadState | null)?.phase, 'fail');
  assert.equal((state as UploadState | null)?.error, 'that picture was flagged');
  if (slot.timer) clearTimeout(slot.timer);
});

test('the component carries the hooks and the marks', () => {
  const ui = read('shared-components/UploadProgress.tsx');
  assert.match(ui, /data-upload=\{kind\}/);
  assert.match(ui, /data-upload-phase=/);
  assert.match(ui, /aria-label="uploaded"/);
  assert.match(ui, /<Tooltip content=\{error\} open=\{said\}>/);
  assert.match(ui, /pathLength=\{100\}/);
  assert.doesNotMatch(ui, /shadow|ring-\d|z-\d|zIndex|\/\/ |\{\/\*/);
  assert.equal(ui.includes(['title', '='].join('')), false);
});
