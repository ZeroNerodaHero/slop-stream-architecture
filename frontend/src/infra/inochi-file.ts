export interface InochiParam {
  uuid: number;
  name: string;
  vec2: boolean;
  min: [number, number];
  max: [number, number];
  defaults: [number, number];
}

export type BindingSource = 'Blendshape' | 'BonePosX' | 'BonePosY' | 'BonePosZ' | 'BoneRotRoll' | 'BoneRotPitch' | 'BoneRotYaw';

export interface SessionBinding {
  param: number;
  axis: 0 | 1;
  kind: 'ratio' | 'expression';
  source: BindingSource;
  sourceName: string;
  inRange: [number, number];
  outRange: [number, number];
  inverse: boolean;
  expression: string;
}

export interface InochiFile {
  name: string;
  author: string;
  licence: string;
  params: InochiParam[];
  bindings: SessionBinding[] | null;
  thumbnail: Blob | null;
}

const MAGIC = 'TRNSRTS\0';
const TEXTURES = 'TEX_SECT';
const EXTRAS = 'EXT_SECT';
const BINDINGS = 'com.inochi2d.inochi-session.bindings';
const PNG = 0;
const BC7 = 2;
const NO_THUMBNAIL = 0xffffffff;
const SOURCES: readonly BindingSource[] = ['Blendshape', 'BonePosX', 'BonePosY', 'BonePosZ', 'BoneRotRoll', 'BoneRotPitch', 'BoneRotYaw'];
const LICENCES: readonly [RegExp, string][] = [
  [/creativecommons\.org\/publicdomain\/zero/i, 'cc0'],
  [/creativecommons\.org\/licenses\/by-sa\//i, 'cc by-sa'],
  [/creativecommons\.org\/licenses\/by-nc\//i, 'cc by-nc'],
  [/creativecommons\.org\/licenses\/by\//i, 'cc by']
];

const latin = (bytes: Uint8Array) => String.fromCharCode(...bytes);
const record = (raw: unknown): Record<string, unknown> | null => (raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null);
const words = (raw: unknown) => (typeof raw === 'string' ? raw.split(/\s+/).filter(Boolean).join(' ').slice(0, 80) : '');
const pair = (raw: unknown, otherwise: [number, number]): [number, number] =>
  Array.isArray(raw) && typeof raw[0] === 'number' && Number.isFinite(raw[0])
    ? [raw[0], typeof raw[1] === 'number' && Number.isFinite(raw[1]) ? raw[1] : otherwise[1]]
    : otherwise;

export function isInochi(file: ArrayBuffer): boolean {
  return file.byteLength >= 12 && latin(new Uint8Array(file, 0, 8)) === MAGIC;
}

function licenceOf(url: string): string {
  for (const [pattern, name] of LICENCES) if (pattern.test(url)) return name;
  return words(url);
}

function paramOf(raw: unknown): InochiParam | null {
  const p = record(raw);
  if (!p || typeof p.uuid !== 'number' || typeof p.name !== 'string') return null;
  return { uuid: p.uuid, name: p.name, vec2: p.is_vec2 === true, min: pair(p.min, [0, 0]), max: pair(p.max, [1, 1]), defaults: pair(p.defaults, [0, 0]) };
}

function bindingOf(raw: unknown): SessionBinding | null {
  const b = record(raw);
  if (!b || typeof b.param !== 'number') return null;
  const kind = b.bindingType === 'RatioBinding' ? 'ratio' : b.bindingType === 'ExpressionBinding' ? 'expression' : null;
  const source = SOURCES.find((name) => name === b.sourceType) ?? 'Blendshape';
  if (!kind) return null;
  return {
    param: b.param,
    axis: b.axis === 1 ? 1 : 0,
    kind,
    source,
    sourceName: typeof b.sourceName === 'string' ? b.sourceName : '',
    inRange: pair(b.inRange, [0, 1]),
    outRange: pair(b.outRange, [0, 1]),
    inverse: b.inverse === true,
    expression: typeof b.expression === 'string' ? b.expression : ''
  };
}

function walk(node: unknown, visit: (node: Record<string, unknown>) => void) {
  const n = record(node);
  if (!n) return;
  visit(n);
  if (Array.isArray(n.children)) for (const child of n.children) walk(child, visit);
}

export function readInochi(file: ArrayBuffer): InochiFile {
  const view = new DataView(file);
  const bytes = new Uint8Array(file);
  const broken = () => new Error('that puppet file is cut short or broken');
  if (!isInochi(file)) throw new Error('not an inochi2d puppet');
  const jsonLength = view.getUint32(8);
  if (12 + jsonLength > file.byteLength) throw broken();
  let json: Record<string, unknown> | null;
  try {
    json = record(JSON.parse(new TextDecoder().decode(bytes.subarray(12, 12 + jsonLength))));
  } catch {
    throw broken();
  }
  if (!json) throw broken();

  let at = 12 + jsonLength;
  const pictures: { kind: number; start: number; end: number }[] = [];
  if (at + 12 <= file.byteLength && latin(bytes.subarray(at, at + 8)) === TEXTURES) {
    const count = view.getUint32(at + 8);
    at += 12;
    for (let i = 0; i < count; i++) {
      if (at + 5 > file.byteLength) throw broken();
      const length = view.getUint32(at);
      const kind = bytes[at + 4]!;
      if (at + 5 + length > file.byteLength) throw broken();
      pictures.push({ kind, start: at + 5, end: at + 5 + length });
      at += 5 + length;
    }
  }
  if (pictures.some((picture) => picture.kind === BC7))
    throw new Error('that puppet keeps its pictures as bc7, which is not drawn here. export it with png or tga pictures');

  let bindings: SessionBinding[] | null = null;
  if (at + 12 <= file.byteLength && latin(bytes.subarray(at, at + 8)) === EXTRAS) {
    const count = view.getUint32(at + 8);
    at += 12;
    for (let i = 0; i < count && at + 4 <= file.byteLength; i++) {
      const nameLength = view.getUint32(at);
      const name = new TextDecoder().decode(bytes.subarray(at + 4, at + 4 + nameLength));
      at += 4 + nameLength;
      if (at + 4 > file.byteLength) break;
      const length = view.getUint32(at);
      const data = bytes.subarray(at + 4, at + 4 + length);
      at += 4 + length;
      if (name !== BINDINGS) continue;
      try {
        const list: unknown = JSON.parse(new TextDecoder().decode(data));
        bindings = Array.isArray(list) ? list.map(bindingOf).filter((b): b is SessionBinding => b !== null) : null;
      } catch {
        bindings = null;
      }
    }
  }

  const composites = new Set<number>();
  let meshGroups = 0;
  walk(json.nodes, (node) => {
    if (node.type === 'Composite' && typeof node.uuid === 'number') composites.add(node.uuid);
    if (node.type === 'MeshGroup') meshGroups++;
  });
  if (meshGroups > 0) throw new Error('that puppet uses mesh groups, which are not drawn here yet');
  walk(json.nodes, (node) => {
    if (!Array.isArray(node.masks)) return;
    for (const mask of node.masks) {
      const source = record(mask)?.source;
      if (typeof source === 'number' && composites.has(source)) throw new Error('that puppet masks with a group of parts, which is not drawn here yet');
    }
  });

  const params = Array.isArray(json.param) ? json.param.map(paramOf).filter((p): p is InochiParam => p !== null) : [];
  const meta = record(json.meta) ?? {};
  const thumbId = typeof meta.thumbnailId === 'number' ? meta.thumbnailId : NO_THUMBNAIL;
  const thumb = thumbId === NO_THUMBNAIL ? undefined : pictures[thumbId];
  return {
    name: words(meta.name),
    author: words(meta.artist) || words(meta.rigger),
    licence: typeof meta.licenseURL === 'string' ? licenceOf(meta.licenseURL) : '',
    params,
    bindings,
    thumbnail: thumb && thumb.kind === PNG ? new Blob([bytes.slice(thumb.start, thumb.end)], { type: 'image/png' }) : null
  };
}
