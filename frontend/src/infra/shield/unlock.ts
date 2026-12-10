export type ServerKey = { kid: string; created_ms: number };

export type UnlockPlan = { put: false; createdMs: number } | { put: true; createdMs: number };

export const unlockPlan = (kid: string, current: ServerKey | null | undefined, now: number): UnlockPlan =>
  current && current.kid === kid ? { put: false, createdMs: current.created_ms } : { put: true, createdMs: now };
