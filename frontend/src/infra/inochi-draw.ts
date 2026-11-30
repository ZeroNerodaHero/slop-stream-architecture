import init, { Puppet } from 'inochi-wasm';
import wasmUrl from 'inochi-wasm/inochi_bg.wasm?url';

import { HERE } from '@/infra/here';
import { buildInochiRig, type InochiPose } from '@/infra/inochi-rig';
import { readInochi } from '@/infra/inochi-file';
import { isSeeThrough } from '@/infra/model-backing';
import type { ModelScene } from '@/infra/model-draw';
import { frameSizeOf, type ModelFrame, modelWidthAspect } from '@/infra/model-frame';
import { type Pose, SHAPE_COUNT } from '@/infra/pose';

const MEASURE = 512;
const FIRST_SCALE = 0.05;
const ALPHA_SEEN = 24;
const TALL = 1.6;
const TALL_SHARE = 0.42;
const HEADROOM = 0.06;
const MEASURE_HEIGHT = 180;
const MAX_YAW = 0.75;
const MAX_PITCH = 0.5;
const MAX_ROLL = 0.5;
const EASE_S = 0.06;
const HOME_S = 0.35;

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

interface Rows {
  top: number;
  bottom: number;
  left: Float32Array;
  right: Float32Array;
  scale: number;
  x: number;
  y: number;
}

function colourOf(css: string): [number, number, number, number] {
  if (isSeeThrough(css)) return [0, 0, 0, 0];
  const n = Number.parseInt(css.slice(1), 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255, 1];
}

export async function createInochiScene(canvas: OffscreenCanvas, file: ArrayBuffer, background: string, frame: ModelFrame): Promise<ModelScene> {
  const about = readInochi(file);
  const gl = canvas.getContext('webgl2', { alpha: true, premultipliedAlpha: true, antialias: true, stencil: true, powerPreference: 'high-performance' });
  if (!gl) throw new Error(`${HERE} will not draw with webgl2 here, so it cannot show a puppet`);
  await init({ module_or_path: wasmUrl });
  let puppet: Puppet;
  try {
    puppet = new Puppet(gl, new Uint8Array(file));
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    throw new Error(`that puppet would not load: ${why.split('\n')[0]!.toLowerCase()}`, { cause: err });
  }
  const rig = buildInochiRig(about.params, about.bindings);
  let clear = colourOf(background);

  const paint = (width: number, height: number, scale: number, x: number, y: number, dt: number, colour = clear) => {
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    gl.viewport(0, 0, width, height);
    gl.clearColor(colour[0], colour[1], colour[2], colour[3]);
    puppet.draw(dt, width, height, scale, x, y);
  };

  const measure = (scale: number, x: number, y: number): Rows | null => {
    paint(MEASURE, MEASURE, scale, x, y, 0, [0, 0, 0, 0]);
    const pixels = new Uint8Array(MEASURE * MEASURE * 4);
    gl.readPixels(0, 0, MEASURE, MEASURE, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    const left = new Float32Array(MEASURE).fill(Number.POSITIVE_INFINITY);
    const right = new Float32Array(MEASURE).fill(Number.NEGATIVE_INFINITY);
    let top = MEASURE;
    let bottom = -1;
    for (let row = 0; row < MEASURE; row++) {
      const py = MEASURE - 1 - row;
      for (let px = 0; px < MEASURE; px++) {
        if (pixels[(row * MEASURE + px) * 4 + 3]! <= ALPHA_SEEN) continue;
        left[py] = Math.min(left[py]!, px);
        right[py] = Math.max(right[py]!, px);
        top = Math.min(top, py);
        bottom = Math.max(bottom, py);
      }
    }
    return bottom < 0 ? null : { top, bottom, left, right, scale, x, y };
  };
  const world = (rows: Rows, px: number, axis: 'x' | 'y') => (px + 0.5 - MEASURE / 2) / rows.scale - rows[axis];

  let scale = FIRST_SCALE;
  let rows = measure(scale, 0, 0);
  for (let tries = 0; tries < 6 && (!rows || rows.top === 0 || rows.bottom === MEASURE - 1); tries++) rows = measure((scale /= 4), 0, 0);
  if (!rows) {
    puppet.free();
    throw new Error('that puppet draws nothing');
  }
  let wide = 0;
  for (let i = rows.top; i <= rows.bottom; i++) wide = Math.max(wide, rows.right[i]! - rows.left[i]!);
  const span = Math.max(rows.bottom - rows.top, wide) / rows.scale;
  const middleX = (world(rows, Math.min(...rows.left), 'x') + world(rows, Math.max(...rows.right), 'x')) / 2;
  const middleY = (world(rows, rows.top, 'y') + world(rows, rows.bottom, 'y')) / 2;
  rows = measure((MEASURE * 0.9) / span, -middleX, -middleY) ?? rows;

  const top = world(rows, rows.top, 'y');
  const bottom = world(rows, rows.bottom + 1, 'y');
  let widest = 0;
  for (let i = rows.top; i <= rows.bottom; i++) widest = Math.max(widest, rows.right[i]! - rows.left[i]! + 1);
  const height = bottom - top;
  const tall = height > (widest / rows.scale) * TALL;
  const shown = tall ? height * TALL_SHARE : height;
  const viewTop = top - shown * HEADROOM;
  const viewHeight = shown * (1 + HEADROOM * 2);
  let lo = Number.POSITIVE_INFINITY;
  let hi = Number.NEGATIVE_INFINITY;
  for (let i = rows.top; i <= rows.bottom; i++) {
    if (world(rows, i, 'y') > viewTop + viewHeight || !Number.isFinite(rows.left[i]!)) continue;
    lo = Math.min(lo, world(rows, rows.left[i]!, 'x'));
    hi = Math.max(hi, world(rows, rows.right[i]! + 1, 'x'));
  }
  const centreX = (lo + hi) / 2;
  const centreY = viewTop + viewHeight / 2;
  const fitAspect = modelWidthAspect(((hi - lo) / 2) * (MEASURE_HEIGHT / viewHeight), MEASURE_HEIGHT);

  let view = { width: 0, height: 0, scale: 1, x: 0, y: 0 };
  const frameTo = (next: ModelFrame) => {
    const size = frameSizeOf(next);
    const s = size.fullHeight / viewHeight;
    const cx = (next.view.x + next.view.w / 2) * size.fullWidth - size.fullWidth / 2;
    const cy = (next.view.y + next.view.h / 2) * size.fullHeight - size.fullHeight / 2;
    view = { width: size.width, height: size.height, scale: s, x: -(centreX + cx / s), y: -(centreY + cy / s) };
  };
  frameTo(frame);

  const now: InochiPose = { face: false, yaw: 0, pitch: 0, roll: 0, x: 0, y: 0, z: 0, shapes: new Float32Array(SHAPE_COUNT) };
  let clock = 0;

  return {
    rig: rig.info,
    fitAspect,
    setFrame: frameTo,
    draw(pose: Pose, dt: number) {
      clock += dt;
      const k = 1 - Math.exp(-dt / (pose.face ? EASE_S : HOME_S));
      const to = pose.face ? pose : null;
      now.face = pose.face;
      now.yaw += (clamp(to?.yaw ?? 0, -MAX_YAW, MAX_YAW) - now.yaw) * k;
      now.pitch += (clamp(to?.pitch ?? 0, -MAX_PITCH, MAX_PITCH) - now.pitch) * k;
      now.roll += (clamp(to?.roll ?? 0, -MAX_ROLL, MAX_ROLL) - now.roll) * k;
      now.x += ((to?.x ?? 0) - now.x) * k;
      now.y += ((to?.y ?? 0) - now.y) * k;
      now.z += ((to?.z ?? 0) - now.z) * k;
      for (let i = 0; i < SHAPE_COUNT; i++) now.shapes[i]! += ((to?.shapes[i] ?? 0) - now.shapes[i]!) * k;
      for (const value of rig.values(now, clock)) puppet.set(value.name, value.x, value.y);
      paint(view.width, view.height, view.scale, view.x, view.y, dt);
    },
    setBackground(css) {
      clear = colourOf(css);
    },
    setExpressions(on) {
      rig.moods = on;
    },
    dispose() {
      puppet.free();
      gl.getExtension('WEBGL_lose_context')?.loseContext();
    }
  };
}
