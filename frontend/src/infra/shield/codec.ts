import { base64urlnopad, hex } from '@scure/base';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

export type Bytes = Uint8Array<ArrayBuffer>;

export const L = (label: string): Bytes => encoder.encode(label) as Bytes;

export const utf8 = (text: string): Bytes => encoder.encode(text) as Bytes;

export const fromUtf8 = (bytes: Uint8Array): string => decoder.decode(bytes);

export const cat = (...parts: Uint8Array[]): Bytes => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};

export const u8 = (n: number): Bytes => new Uint8Array([n & 0xff]);

export const u32 = (n: number): Bytes => {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, n);
  return out;
};

export const u64 = (n: number | bigint): Bytes => {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt(n));
  return out;
};

export const enc = (x: string | Uint8Array): Bytes => {
  const bytes = typeof x === 'string' ? utf8(x) : x;
  return cat(u32(bytes.length), bytes);
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const isUuid = (s: unknown): s is string => typeof s === 'string' && UUID.test(s);

export const uuid16 = (id: string): Bytes => {
  if (!isUuid(id)) throw new Error('bad uuid');
  return hex.decode(id.replace(/-/g, '')) as Bytes;
};

export const b64u = {
  encode: (bytes: Uint8Array): string => base64urlnopad.encode(bytes),
  decode: (text: string): Bytes => base64urlnopad.decode(text) as Bytes
};

export const toHex = (bytes: Uint8Array): string => hex.encode(bytes);

export const fromHex = (text: string): Bytes => hex.decode(text) as Bytes;

export const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

export const random = (n: number): Bytes => crypto.getRandomValues(new Uint8Array(n));

const BUCKETS = [256, 512, 1024, 2048, 4096];
export const MAX_INNER_BYTES = 64 * 1024;

export const pad = (bytes: Uint8Array): Bytes => {
  if (bytes.length > MAX_INNER_BYTES) throw new Error('message too big');
  const need = bytes.length + 1;
  const size = BUCKETS.find((b) => b >= need) ?? Math.ceil(need / 4096) * 4096;
  const out = new Uint8Array(size);
  out.set(bytes);
  out[bytes.length] = 0x80;
  return out;
};

export const unpad = (bytes: Uint8Array): Bytes => {
  let i = bytes.length - 1;
  while (i >= 0 && bytes[i] === 0) i--;
  if (i < 0 || bytes[i] !== 0x80) throw new Error('bad padding');
  return bytes.slice(0, i) as Bytes;
};

export const wipeBytes = (...arrays: (Uint8Array | null | undefined)[]) => {
  for (const a of arrays) a?.fill(0);
};
