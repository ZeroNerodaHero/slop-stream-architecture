import type { RigInfo, RigPart } from './face-wire.ts';
import { compileExpr, type ExprScope } from './inochi-expr.ts';
import type { BindingSource, InochiParam, SessionBinding } from './inochi-file.ts';
import { type Shape, SHAPE_COUNT, SHAPES, shapeIndex } from './pose.ts';

export interface InochiPose {
  face: boolean;
  yaw: number;
  pitch: number;
  roll: number;
  x: number;
  y: number;
  z: number;
  shapes: Float32Array;
}

export interface ParamValue {
  name: string;
  x: number;
  y: number;
}

export interface InochiRig {
  readonly info: RigInfo;
  moods: boolean;
  values(pose: InochiPose, clock: number): readonly ParamValue[];
}

interface Frame {
  pose: InochiPose;
  shapes: Float32Array;
  clock: number;
}

type Read = (frame: Frame) => number;
type Fill = 'signed' | 'unit' | 'open';

const DEG = 180 / Math.PI;
const YAW_DEG = 30;
const PITCH_DEG = 20;
const ROLL_DEG = 30;
const BODY_SHARE = 0.5;
const BREATH_S = 4.2;
const BLINK_S = 0.16;
const BLINK_EVERY_MIN_S = 2.4;
const BLINK_EVERY_MAX_S = 5.5;
const MOODY: readonly boolean[] = SHAPES.map((name) => /^(brow|cheek|nose|eyeWide|eyeSquint|mouthSmile|mouthFrown|mouthDimple)/.test(name));

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const plain = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, '');
const shape = (name: Shape): Read => {
  const i = shapeIndex(name);
  return (f) => f.shapes[i]!;
};
const avg =
  (a: Read, b: Read): Read =>
  (f) =>
    (a(f) + b(f)) / 2;
const minus =
  (a: Read, b: Read): Read =>
  (f) =>
    a(f) - b(f);

const ARKIT = new Map<string, Read>();
for (const name of SHAPES) {
  const key = plain(name);
  ARKIT.set(key, shape(name));
  if (key.endsWith('left')) ARKIT.set(`${key.slice(0, -4)}l`, shape(name));
  if (key.endsWith('right')) ARKIT.set(`${key.slice(0, -5)}r`, shape(name));
}

const mouthOpen: Read = (f) =>
  clamp(
    Math.max(
      f.shapes[shapeIndex('jawOpen')]!,
      avg(shape('mouthLowerDownLeft'), shape('mouthUpperUpLeft'))(f) + avg(shape('mouthLowerDownRight'), shape('mouthUpperUpRight'))(f)
    ),
    0,
    1
  );
const emotion: Read = (f) => clamp(avg(shape('mouthSmileLeft'), shape('mouthSmileRight'))(f) - avg(shape('mouthFrownLeft'), shape('mouthFrownRight'))(f), -1, 1);
const eyeX = { Left: minus(shape('eyeLookOutLeft'), shape('eyeLookInLeft')), Right: minus(shape('eyeLookInRight'), shape('eyeLookOutRight')) };
const eyeY = { Left: minus(shape('eyeLookUpLeft'), shape('eyeLookDownLeft')), Right: minus(shape('eyeLookUpRight'), shape('eyeLookDownRight')) };
const blink = { Left: shape('eyeBlinkLeft'), Right: shape('eyeBlinkRight') };
const wide = { Left: shape('eyeWideLeft'), Right: shape('eyeWideRight') };
const brow = {
  Left: (f: Frame) => clamp(Math.max(shape('browOuterUpLeft')(f), shape('browInnerUp')(f)) - shape('browDownLeft')(f), -1, 1),
  Right: (f: Frame) => clamp(Math.max(shape('browOuterUpRight')(f), shape('browInnerUp')(f)) - shape('browDownRight')(f), -1, 1)
};

const FT: Record<string, Read> = {
  fteyeblinkleft: blink.Left,
  fteyexleft: eyeX.Left,
  fteyeyleft: eyeY.Left,
  fteyesquintleft: shape('eyeSquintLeft'),
  fteyewidenleft: wide.Left,
  fteyeblinkright: blink.Right,
  fteyexright: eyeX.Right,
  fteyeyright: eyeY.Right,
  fteyesquintright: shape('eyeSquintRight'),
  fteyewidenright: wide.Right,
  ftmouthopen: mouthOpen,
  ftmouthx: (f) => (1 + shape('mouthLeft')(f) - shape('mouthRight')(f)) / 2,
  ftmouthemotion: (f) => (1 + emotion(f)) / 2,
  fta: shape('jawOpen'),
  fti: avg(shape('mouthUpperUpLeft'), shape('mouthUpperUpRight')),
  ftu: shape('mouthPucker'),
  fte: avg(shape('mouthStretchLeft'), shape('mouthStretchRight')),
  fto: shape('mouthFunnel')
};

const blendRead = (name: string): Read => FT[plain(name)] ?? ARKIT.get(plain(name)) ?? (() => 0);

const headYaw: Read = (f) => -f.pose.yaw * DEG;
const headPitch: Read = (f) => f.pose.pitch * DEG;
const headRoll: Read = (f) => -f.pose.roll * DEG;

function boneRead(name: string, what: 'x' | 'y' | 'z' | 'roll' | 'pitch' | 'yaw'): Read {
  if (plain(name) !== 'head') return () => 0;
  if (what === 'yaw') return headYaw;
  if (what === 'pitch') return (f) => -headPitch(f);
  if (what === 'roll') return (f) => -headRoll(f);
  return (f) => f.pose[what];
}

const SOURCE_BONE: Record<Exclude<BindingSource, 'Blendshape'>, 'x' | 'y' | 'z' | 'roll' | 'pitch' | 'yaw'> = {
  BonePosX: 'x',
  BonePosY: 'y',
  BonePosZ: 'z',
  BoneRotRoll: 'roll',
  BoneRotPitch: 'pitch',
  BoneRotYaw: 'yaw'
};

const PARTS: readonly [RigPart, RegExp][] = [
  ['eyes', /eyelook|fteye[xy]/i],
  ['blink', /eyeblink|eye_?blink|fteyeblink/i],
  ['mouth', /jawopen|ftmouthopen|mouthopen|lowerdown|\bft[aiueo]\b/i],
  ['brows', /brow/i],
  ['smile', /smile|frown|ftmouthemotion/i]
];
const partsIn = (text: string) => PARTS.filter(([, pattern]) => pattern.test(text)).map(([part]) => part);

type Axis = (frame: Frame) => number;

function fill(param: InochiParam, axis: 0 | 1, mode: Fill, read: Read): Axis {
  const lo = param.min[axis];
  const hi = param.max[axis];
  const rest = clamp(param.defaults[axis], Math.min(lo, hi), Math.max(lo, hi));
  if (mode === 'unit') return (f) => lo + clamp(read(f), 0, 1) * (hi - lo);
  if (mode === 'open') {
    const open = rest > lo ? rest : hi;
    return (f) => lo + clamp(read(f), 0, 1) * (open - lo);
  }
  return (f) => {
    const v = clamp(read(f), -1, 1);
    const centre = rest > lo && rest < hi ? rest : (lo + hi) / 2;
    return v >= 0 ? centre + v * (hi - centre) : centre + v * (centre - lo);
  };
}

interface Guess {
  x?: [Fill, Read, RigPart?];
  y?: [Fill, Read, RigPart?];
}

const turn =
  (read: Read, limit: number, share = 1): Read =>
  (f) =>
    (read(f) * share) / limit;

function sideOf(name: string): 'Left' | 'Right' | null {
  if (name.includes('left')) return 'Left';
  if (name.includes('right')) return 'Right';
  if (/(eye|brow)l(open|smile|y|x|form|angle|blink)/.test(name)) return 'Left';
  if (/(eye|brow)r(open|smile|y|x|form|angle|blink)/.test(name)) return 'Right';
  return null;
}

function guess(param: InochiParam): Guess | null {
  const name = plain(param.name);
  if (/phys|physics|hair|tail|skirt|ribbon|sleeve|ear/.test(name) && !/eye|mouth|head|brow/.test(name)) return null;
  if (/breath/.test(name)) return { x: ['unit', (f) => (1 + Math.sin((f.clock / BREATH_S) * 2 * Math.PI)) / 2] };
  const body = /body/.test(name);
  if (/head|body|^paramangle|^angle/.test(name)) {
    const share = body ? BODY_SHARE : 1;
    const yaw = turn(headYaw, YAW_DEG, share);
    const pitch = turn(headPitch, PITCH_DEG, share);
    const roll = turn(headRoll, ROLL_DEG, share);
    if (/anglez|roll|tilt/.test(name)) return { x: ['signed', roll] };
    if (/angley|pitch|nod/.test(name) && !param.vec2) return { x: ['signed', pitch] };
    if (/anglex|yaw|turn/.test(name) && !param.vec2) return { x: ['signed', yaw] };
    if (param.vec2 && /xy|yaw|pitch|angle|move|turn|head|body/.test(name)) return { x: ['signed', yaw], y: ['signed', pitch] };
    return null;
  }
  const side = sideOf(name);
  if (/eye/.test(name)) {
    if (/smile|squint/.test(name)) return null;
    if (/ball|move|xy|look|gaze/.test(name)) {
      const x = side ? eyeX[side] : avg(eyeX.Left, eyeX.Right);
      const y = side ? eyeY[side] : avg(eyeY.Left, eyeY.Right);
      if (param.vec2) return { x: ['signed', x, 'eyes'], y: ['signed', y, 'eyes'] };
      if (name.endsWith('y')) return { x: ['signed', y, 'eyes'] };
      return { x: ['signed', x, 'eyes'] };
    }
    const closed = side ? blink[side] : avg(blink.Left, blink.Right);
    if (/blink|close/.test(name)) return { x: ['unit', closed, 'blink'] };
    if (/open/.test(name)) return { x: ['open', (f) => 1 - closed(f), 'blink'] };
    return null;
  }
  if (/brow/.test(name)) {
    const read = side ? brow[side] : avg(brow.Left, brow.Right);
    return { x: ['signed', read, 'brows'] };
  }
  if (/mouth/.test(name)) {
    if (param.vec2 && /shape|form|emotion|open/.test(name)) return { x: ['signed', emotion, 'smile'], y: ['unit', mouthOpen, 'mouth'] };
    if (/form|emotion|smile/.test(name)) return { x: ['signed', emotion, 'smile'] };
    if (/open|jaw/.test(name)) return { x: ['unit', mouthOpen, 'mouth'] };
    if (/funnel/.test(name)) return { x: ['unit', shape('mouthFunnel')] };
    if (name.endsWith('mouthx')) return { x: ['signed', (f) => shape('mouthLeft')(f) - shape('mouthRight')(f)] };
    if (/shape/.test(name)) return { x: ['signed', emotion, 'smile'] };
  }
  return null;
}

function fromBinding(param: InochiParam, binding: SessionBinding): { axis: Axis; parts: RigPart[] } | null {
  if (binding.kind === 'ratio') {
    if (!binding.sourceName) return null;
    const read = binding.source === 'Blendshape' ? blendRead(binding.sourceName) : boneRead(binding.sourceName, SOURCE_BONE[binding.source]);
    const [a, b] = binding.inRange;
    const [lo, hi] = binding.outRange;
    const span = b - a || 1;
    return {
      axis: (f) => {
        const t = clamp((read(f) - a) / span, 0, 1);
        return lo + (binding.inverse ? 1 - t : t) * (hi - lo);
      },
      parts: partsIn(binding.sourceName)
    };
  }
  let expr;
  try {
    expr = compileExpr(binding.expression);
  } catch {
    return null;
  }
  const axisLo = param.min[binding.axis];
  const axisHi = param.max[binding.axis];
  let last = param.defaults[binding.axis];
  let frame: Frame | null = null;
  const cache = new Map<string, Read>();
  const scope: ExprScope = {
    blend: (name) => {
      let read = cache.get(name);
      if (!read) cache.set(name, (read = blendRead(name)));
      return frame ? read(frame) : 0;
    },
    bone: (name, what) => (frame ? boneRead(name, what)(frame) : 0),
    time: () => frame?.clock ?? 0
  };
  return {
    axis: (f) => {
      frame = f;
      const v = expr(scope);
      if (Number.isFinite(v)) last = clamp(axisLo + v * (axisHi - axisLo), Math.min(axisLo, axisHi), Math.max(axisLo, axisHi));
      return last;
    },
    parts: partsIn(binding.expression)
  };
}

export function buildInochiRig(params: readonly InochiParam[], bindings: readonly SessionBinding[] | null): InochiRig {
  const parts = new Set<RigPart>();
  const drivers: { param: InochiParam; x: Axis | null; y: Axis | null; out: ParamValue }[] = [];
  for (const param of params) {
    const own = bindings?.filter((b) => b.param === param.uuid) ?? [];
    const axes: [Axis | null, Axis | null] = [null, null];
    for (const binding of own) {
      const made = fromBinding(param, binding);
      if (!made) continue;
      axes[binding.axis] = made.axis;
      for (const part of made.parts) parts.add(part);
    }
    const unbound = bindings === null || own.some((b) => !axes[b.axis]);
    const guessed = unbound ? guess(param) : null;
    for (const [axis, key] of [
      [0, 'x'],
      [1, 'y']
    ] as const) {
      const g = guessed?.[key];
      if (axes[axis] || !g || (axis === 1 && !param.vec2)) continue;
      if (bindings !== null && !own.some((b) => b.axis === axis)) continue;
      axes[axis] = fill(param, axis, g[0], g[1]);
      if (g[2]) parts.add(g[2]);
    }
    if (axes[0] || axes[1]) drivers.push({ param, x: axes[0], y: axes[1], out: { name: param.name, x: param.defaults[0], y: param.defaults[1] } });
  }

  const work = new Float32Array(SHAPE_COUNT);
  const out = drivers.map((d) => d.out);
  let nextBlink = BLINK_EVERY_MIN_S;
  const order = (['eyes', 'blink', 'mouth', 'brows', 'smile'] as const).filter((part) => parts.has(part));
  const rig: InochiRig = {
    info: { kind: order.some((part) => part !== 'eyes') ? 'shapes' : 'none', parts: order },
    moods: true,
    values(pose, clock) {
      for (let i = 0; i < SHAPE_COUNT; i++) work[i] = rig.moods || !MOODY[i] ? pose.shapes[i]! : 0;
      if (!pose.face) {
        if (clock >= nextBlink + BLINK_S) nextBlink = clock + BLINK_EVERY_MIN_S + Math.random() * (BLINK_EVERY_MAX_S - BLINK_EVERY_MIN_S);
        const through = (clock - nextBlink) / BLINK_S;
        const shut = through > 0 && through < 1 ? 1 - Math.abs(through * 2 - 1) : 0;
        work[shapeIndex('eyeBlinkLeft')] = Math.max(work[shapeIndex('eyeBlinkLeft')]!, shut);
        work[shapeIndex('eyeBlinkRight')] = Math.max(work[shapeIndex('eyeBlinkRight')]!, shut);
      }
      const frame: Frame = { pose, shapes: work, clock };
      for (const d of drivers) {
        d.out.x = d.x ? d.x(frame) : d.param.defaults[0];
        d.out.y = d.y ? d.y(frame) : d.param.defaults[1];
      }
      return out;
    }
  };
  return rig;
}
