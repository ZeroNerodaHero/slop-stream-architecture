import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { compileExpr } from '../src/infra/inochi-expr.ts';
import { type InochiParam, isInochi, readInochi } from '../src/infra/inochi-file.ts';
import { buildInochiRig, type InochiPose } from '../src/infra/inochi-rig.ts';
import { SHAPE_COUNT, shapeIndex, type Shape } from '../src/infra/pose.ts';

const demo = readFileSync(new URL('../src/assets/models/arch-chan.inp', import.meta.url));
const demoBuffer = demo.buffer.slice(demo.byteOffset, demo.byteOffset + demo.byteLength);

const scope = (shapes: Record<string, number> = {}, t = 0) => ({ blend: (name: string) => shapes[name] ?? 0, bone: () => 0, time: () => t });

const pose = (shapes: Partial<Record<Shape, number>> = {}, head: Partial<InochiPose> = {}): InochiPose => {
  const out = new Float32Array(SHAPE_COUNT);
  for (const [name, value] of Object.entries(shapes)) out[shapeIndex(name as Shape)] = value;
  return { face: true, yaw: 0, pitch: 0, roll: 0, x: 0, y: 0, z: 0, shapes: out, ...head };
};

const valueOf = (values: readonly { name: string; x: number; y: number }[], name: string) => {
  const hit = values.find((v) => v.name.replace(/\0/g, '') === name);
  assert.ok(hit, `${name} is driven`);
  return hit;
};

test('session expressions read the same as inochi session does', () => {
  const eye = compileExpr('clamp((0.80-BLEND("ftEyeBlinkLeft"))+(BLEND("ftEyeWidenLeft")/2),0, 1)');
  assert.equal(eye(scope()), 0.8);
  assert.equal(eye(scope({ ftEyeBlinkLeft: 1 })), 0);
  assert.equal(eye(scope({ ftEyeWidenLeft: 1 })), 1);
  assert.ok(Math.abs(compileExpr('usin(time()*1.5)')(scope({}, Math.PI / 3)) - 1) < 1e-9);
  assert.equal(compileExpr('return 2 ^ 3 - -1')(scope()), 9);
  assert.equal(compileExpr('0.5+(BLEND("BrowDownLeft")-(BLEND("BrowOuterUpLeft")))')(scope({ BrowDownLeft: 0.25 })), 0.75);
});

test('an expression that is not understood is refused, not guessed', () => {
  assert.throws(() => compileExpr('os.exit()'));
  assert.throws(() => compileExpr('clamp(1, 2)'));
  assert.throws(() => compileExpr('1 +'));
  assert.throws(() => compileExpr('BLEND(1)'));
});

test('the demo puppet reads as an inochi2d file with its session bindings', () => {
  assert.ok(isInochi(demoBuffer));
  const file = readInochi(demoBuffer);
  assert.equal(file.params.length, 19);
  assert.equal(file.bindings?.length, 19);
  assert.equal(file.thumbnail, null);
  assert.ok(file.params.some((p) => p.name === 'HeadXY' && p.vec2));
});

test('a cut short or bc7 puppet is refused in words', () => {
  assert.throws(() => readInochi(demoBuffer.slice(0, 40)), /cut short or broken/);
  const json = new TextEncoder().encode(JSON.stringify({ meta: {}, nodes: { type: 'Node', children: [] }, param: [] }));
  const file = new Uint8Array(12 + json.length + 12 + 5 + 4);
  file.set(new TextEncoder().encode('TRNSRTS\0'), 0);
  const view = new DataView(file.buffer);
  view.setUint32(8, json.length);
  file.set(json, 12);
  let at = 12 + json.length;
  file.set(new TextEncoder().encode('TEX_SECT'), at);
  view.setUint32(at + 8, 1);
  at += 12;
  view.setUint32(at, 4);
  file[at + 4] = 2;
  assert.throws(() => readInochi(file.buffer), /bc7/);
});

test('the demo puppet follows the face: head, blink, mouth, brows and smile', () => {
  const file = readInochi(demoBuffer);
  const rig = buildInochiRig(file.params, file.bindings);
  assert.equal(rig.info.kind, 'shapes');
  assert.deepEqual(rig.info.parts, ['eyes', 'blink', 'mouth', 'brows', 'smile']);
  const rest = [...rig.values(pose(), 0)].map((v) => ({ ...v }));
  assert.ok(Math.abs(valueOf(rest, 'Eye:: Left:: Open').x - 0.96) < 1e-6);
  assert.equal(valueOf(rest, 'HeadXY').x, 0);
  const shut = [...rig.values(pose({ eyeBlinkLeft: 1, jawOpen: 1 }), 0)].map((v) => ({ ...v }));
  assert.equal(valueOf(shut, 'Eye:: Left:: Open').x, 0);
  assert.ok(valueOf(shut, 'Eye:: Right:: Open').x > 0.9);
  assert.ok(valueOf(shut, 'Mouth:: Jaw Open').x > 1.4);
  assert.ok(valueOf(shut, 'Mouth:: Open / Emotion').y > 0.9);
  const turned = [...rig.values(pose({}, { yaw: 0.3, pitch: 0.2, roll: 0.3 }), 0)].map((v) => ({ ...v }));
  assert.ok(valueOf(turned, 'HeadXY').x < -0.5);
  assert.ok(valueOf(turned, 'HeadXY').y > 0.5);
  assert.ok(valueOf(turned, 'Head Tilt').x < -0.5);
  const down = [...rig.values(pose({ browDownLeft: 1 }), 0)].map((v) => ({ ...v }));
  assert.equal(valueOf(rest, 'Eyebrow:: Left').x, 0);
  assert.equal(valueOf(down, 'Eyebrow:: Left').x, 1);
});

test('with no session bindings the params are matched by name', () => {
  const param = (uuid: number, name: string, vec2 = false, defaults: [number, number] = [0, 0]): InochiParam => ({
    uuid,
    name,
    vec2,
    min: [-1, -1],
    max: [1, 1],
    defaults
  });
  const params = [
    param(1, 'Head:: Yaw-Pitch', true),
    param(2, 'Eye:: Left:: Blink'),
    { ...param(3, 'Mouth:: Shape', true), min: [-1, 0] as [number, number] },
    param(4, 'Breath'),
    param(5, 'Front Hair:: Left1:: Physics'),
    param(6, 'ParamAngleZ')
  ];
  const rig = buildInochiRig(params, null);
  const values = [...rig.values(pose({ eyeBlinkLeft: 1, jawOpen: 1, mouthSmileLeft: 1, mouthSmileRight: 1 }, { yaw: -0.6, roll: 0.6 }), 0)].map((v) => ({ ...v }));
  assert.equal(valueOf(values, 'Head:: Yaw-Pitch').x, 1);
  assert.equal(valueOf(values, 'Eye:: Left:: Blink').x, 1);
  assert.equal(valueOf(values, 'Mouth:: Shape').x, 1);
  assert.equal(valueOf(values, 'Mouth:: Shape').y, 1);
  assert.equal(valueOf(values, 'ParamAngleZ').x, -1);
  assert.ok(values.some((v) => v.name === 'Breath'));
  assert.ok(!values.some((v) => v.name.includes('Physics')));
  assert.deepEqual(rig.info.parts, ['blink', 'mouth', 'smile']);
});

test('expressions off leave brows and smile at rest', () => {
  const file = readInochi(demoBuffer);
  const rig = buildInochiRig(file.params, file.bindings);
  rig.moods = false;
  const values = [...rig.values(pose({ browDownLeft: 1, mouthSmileLeft: 1, mouthSmileRight: 1 }), 0)].map((v) => ({ ...v }));
  assert.equal(valueOf(values, 'Eyebrow:: Left').x, 0);
});
