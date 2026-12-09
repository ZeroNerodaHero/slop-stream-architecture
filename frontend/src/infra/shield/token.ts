import { b64u, fromUtf8, isUuid, utf8 } from './codec.ts';
import { MIMES } from './inner.ts';
import { digest, verifySig } from './primitives.ts';

export const MEDIA_KINDS = ['image', 'video', 'poster', 'audio', 'preview'] as const;
export type MediaKind = (typeof MEDIA_KINDS)[number];

export type Claims = {
  v: 1;
  tid: string;
  kind: MediaKind;
  sha256: string;
  mime: string;
  bytes: number;
  place: string;
  uploader: string;
  nsfw: boolean;
  graphic: boolean;
  checked: boolean;
  iat: number;
  mkid: string;
};

export type ModKey = { mkid: string; pk?: string; ed25519?: string };

export type Expect = { place: string; uploader: string; sha256: string; bytes: number; mime: string; kind: MediaKind };

export type Verdict = { ok: true; claims: Claims; old: boolean } | { ok: false; why: string };

export const TOKEN_LABEL = 'nodentity/shield/v1/modtoken';
export const OLD_SECS = 30 * 24 * 60 * 60;

const B64U = /^[A-Za-z0-9_-]+$/;
const HEX64 = /^[0-9a-f]{64}$/;

export const mkidOf = (pk: Uint8Array): string => b64u.encode(digest(pk).slice(0, 8));

export const tokenMessage = (body: string) => utf8(`${TOKEN_LABEL}\0${body}`);

const isBool = (x: unknown): x is boolean => typeof x === 'boolean';
const isNat = (x: unknown): x is number => typeof x === 'number' && Number.isInteger(x) && x >= 0;

export function claimsOf(raw: unknown): Claims | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const c = raw as Record<string, unknown>;
  if (c.v !== 1) return null;
  if (typeof c.tid !== 'string' || !B64U.test(c.tid) || c.tid.length > 32) return null;
  if (typeof c.kind !== 'string' || !(MEDIA_KINDS as readonly string[]).includes(c.kind)) return null;
  if (typeof c.sha256 !== 'string' || !HEX64.test(c.sha256)) return null;
  if (typeof c.mime !== 'string' || !(MIMES as readonly string[]).includes(c.mime)) return null;
  if (!isNat(c.bytes) || typeof c.place !== 'string' || c.place.length > 200 || !isUuid(c.uploader)) return null;
  if (!isBool(c.nsfw) || !isBool(c.graphic) || !isBool(c.checked) || !isNat(c.iat)) return null;
  if (typeof c.mkid !== 'string' || !B64U.test(c.mkid) || c.mkid.length > 16) return null;
  return c as Claims;
}

export function readToken(token: string): { claims: Claims; body: string; sig: Uint8Array } | null {
  if (typeof token !== 'string' || token.length > 2048) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [body, sigText] = parts as [string, string];
  if (!B64U.test(body) || !B64U.test(sigText)) return null;
  try {
    const sig = b64u.decode(sigText);
    if (sig.length !== 64) return null;
    const claims = claimsOf(JSON.parse(fromUtf8(b64u.decode(body))));
    return claims ? { claims, body, sig } : null;
  } catch {
    return null;
  }
}

export function verifyToken(token: string, keys: readonly ModKey[], want: Expect, nowSecs = Math.floor(Date.now() / 1000)): Verdict {
  const read = readToken(token);
  if (!read) return { ok: false, why: 'bad token' };
  const { claims, body, sig } = read;
  const key = keys.find((k) => k.mkid === claims.mkid);
  const raw = key?.pk ?? key?.ed25519;
  if (!raw) return { ok: false, why: 'unknown key' };
  let pk: Uint8Array;
  try {
    pk = b64u.decode(raw);
  } catch {
    return { ok: false, why: 'unknown key' };
  }
  if (pk.length !== 32 || mkidOf(pk) !== claims.mkid) return { ok: false, why: 'unknown key' };
  if (!verifySig(sig, tokenMessage(body), pk)) return { ok: false, why: 'bad signature' };
  if (claims.uploader !== want.uploader) return { ok: false, why: 'wrong uploader' };
  if (claims.place !== want.place) return { ok: false, why: 'wrong place' };
  if (claims.sha256 !== want.sha256) return { ok: false, why: 'wrong sha' };
  if (claims.bytes !== want.bytes) return { ok: false, why: 'wrong size' };
  if (claims.mime !== want.mime) return { ok: false, why: 'wrong mime' };
  if (claims.kind !== want.kind) return { ok: false, why: 'wrong kind' };
  return { ok: true, claims, old: nowSecs - claims.iat > OLD_SECS };
}
