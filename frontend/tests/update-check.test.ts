import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  downloadPercent,
  downloadShare,
  FIRST_STEP,
  type InstallStep,
  megabytes,
  newerBuild,
  nextStep,
  progressText,
  sizeText,
  stepText
} from '../src/infra/update-check.ts';

test('a different build on the server is newer', () => {
  assert.equal(newerBuild('abc1234', { build: 'def5678' }), 'def5678');
});

test('the same build is not newer', () => {
  assert.equal(newerBuild('abc1234', { build: 'abc1234' }), null);
});

test('a dev build never asks to reload', () => {
  assert.equal(newerBuild('dev', { build: 'def5678' }), null);
});

test('a server answering dev or nothing usable is ignored', () => {
  assert.equal(newerBuild('abc1234', { build: 'dev' }), null);
  assert.equal(newerBuild('abc1234', { build: '' }), null);
  assert.equal(newerBuild('abc1234', { build: 7 }), null);
  assert.equal(newerBuild('abc1234', {}), null);
  assert.equal(newerBuild('abc1234', null), null);
  assert.equal(newerBuild('abc1234', '<!doctype html>'), null);
});

test('progress reads a percent when the size is known', () => {
  assert.equal(progressText(0, 200), 'downloading 0%');
  assert.equal(progressText(99, 200), 'downloading 49%');
  assert.equal(progressText(250, 200), 'downloading 100%');
});

test('progress reads megabytes when the size is unknown', () => {
  assert.equal(progressText(0, null), 'downloading');
  assert.equal(progressText(3 * 1024 * 1024, null), 'downloading 3.0 MB');
});

test('megabytes read with one decimal', () => {
  assert.equal(megabytes(0), '0.0');
  assert.equal(megabytes(41.3 * 1024 * 1024), '41.3');
  assert.equal(megabytes(-5), '0.0');
});

test('the share and percent need a known size', () => {
  assert.equal(downloadShare(10, null), null);
  assert.equal(downloadShare(10, 0), null);
  assert.equal(downloadShare(50, 200), 0.25);
  assert.equal(downloadShare(300, 200), 1);
  assert.equal(downloadPercent(99, 200), 49);
  assert.equal(downloadPercent(250, 200), 100);
  assert.equal(downloadPercent(5, null), null);
});

test('size reads done of total, or done alone', () => {
  const mb = 1024 * 1024;
  assert.equal(sizeText(41.3 * mb, 66.6 * mb), '41.3 MB of 66.6 MB');
  assert.equal(sizeText(70 * mb, 66.6 * mb), '66.6 MB of 66.6 MB');
  assert.equal(sizeText(23.4 * mb, null), '23.4 MB');
  assert.equal(sizeText(0, null), '0.0 MB');
});

test('download events step through downloading then installing', () => {
  let step: InstallStep = FIRST_STEP;
  step = nextStep(step, { event: 'Started', data: { contentLength: 1000 } });
  assert.deepEqual(step, { phase: 'downloading', done: 0, total: 1000 });
  step = nextStep(step, { event: 'Progress', data: { chunkLength: 300 } });
  step = nextStep(step, { event: 'Progress', data: { chunkLength: 200 } });
  assert.deepEqual(step, { phase: 'downloading', done: 500, total: 1000 });
  step = nextStep(step, { event: 'Finished' });
  assert.deepEqual(step, { phase: 'installing' });
  assert.deepEqual(nextStep(step, { event: 'Progress', data: { chunkLength: 10 } }), { phase: 'installing' });
});

test('an unknown or empty length leaves the total unknown', () => {
  assert.deepEqual(nextStep(FIRST_STEP, { event: 'Started', data: {} }), { phase: 'downloading', done: 0, total: null });
  assert.deepEqual(nextStep(FIRST_STEP, { event: 'Started', data: { contentLength: 0 } }), { phase: 'downloading', done: 0, total: null });
});

test('progress before started still counts', () => {
  assert.deepEqual(nextStep(FIRST_STEP, { event: 'Progress', data: { chunkLength: 42 } }), { phase: 'downloading', done: 42, total: null });
});

test('each step has banner text', () => {
  assert.equal(stepText({ phase: 'downloading', done: 50, total: 200 }), 'downloading 25%');
  assert.equal(stepText({ phase: 'installing' }), 'installing');
  assert.equal(stepText({ phase: 'restarting' }), 'restarting');
});
