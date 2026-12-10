import type { ShieldKey, ShieldKeyBody } from '../api.ts';
import { b64u } from './codec.ts';
import { type Derived, deriveFromSeed, publicOf, toWire } from './keys.ts';
import type { SelfRecord } from './keystore.ts';

export type SeedDeps = {
  put: (body: ShieldKeyBody) => Promise<{ key: ShieldKey }>;
  keep: (keys: Derived, accountId: string, createdMs: number, seed: Uint8Array) => Promise<SelfRecord>;
  ready: (record: SelfRecord) => Promise<void>;
  now: () => number;
};

export type SeedResult = 'ok' | 'bad' | 'mismatch';

export const useSeedWith = async (deps: SeedDeps, seed: Uint8Array, expectKid: string | null, myId: string, current: ShieldKey | null): Promise<{ result: SeedResult; key: ShieldKey | null }> => {
  const keys = deriveFromSeed(seed, myId);
  try {
    const kid = b64u.encode(keys.kid);
    if (expectKid && kid !== expectKid) return { result: 'mismatch', key: current };
    let key = current;
    let createdMs = current?.created_ms ?? deps.now();
    if (!current || current.kid !== kid) {
      const pub = publicOf(keys, myId, expectKid ? createdMs : deps.now());
      const { user_id: _drop, ...body } = toWire(pub);
      key = (await deps.put(body)).key;
      createdMs = pub.createdMs;
    }
    const record = await deps.keep(keys, myId, createdMs, seed);
    await deps.ready(record);
    return { result: 'ok', key };
  } finally {
    keys.xsk.fill(0);
    keys.edSeed.fill(0);
    keys.cacheKey.fill(0);
  }
};
