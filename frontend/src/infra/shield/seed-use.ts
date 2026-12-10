import type { ShieldKey, ShieldKeyBody } from '../api.ts';
import { b64u } from './codec.ts';
import { type Derived, deriveFromSeed, publicOf, toWire } from './keys.ts';
import type { SelfRecord } from './keystore.ts';
import { unlockPlan } from './unlock.ts';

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
    const plan = unlockPlan(kid, current, deps.now());
    let key = current;
    if (plan.put) {
      const { user_id: _drop, ...body } = toWire(publicOf(keys, myId, plan.createdMs));
      key = (await deps.put(body)).key;
    }
    const record = await deps.keep(keys, myId, plan.createdMs, seed);
    await deps.ready(record);
    return { result: 'ok', key };
  } finally {
    keys.xsk.fill(0);
    keys.edSeed.fill(0);
    keys.cacheKey.fill(0);
  }
};
