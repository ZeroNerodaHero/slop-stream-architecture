export interface Found {
  q: string;
  people: number | null;
  yours: number;
  discover: number;
  live: number;
}

export interface Shown {
  people: boolean;
  yours: boolean;
  discover: boolean;
  live: boolean;
  miss: boolean;
}

export function shownSections({ q, people, yours, discover, live }: Found): Shown {
  if (!q) return { people: false, yours: true, discover: true, live: live > 0, miss: false };
  const miss = people === 0 && yours === 0 && discover === 0 && live === 0;
  return { people: !miss && people !== 0, yours: yours > 0, discover: discover > 0, live: live > 0, miss };
}

export type CreateAs = 'make' | 'login' | null;

export function createAs(me: string | null | undefined, canMake: boolean): CreateAs {
  if (me === undefined) return null;
  if (me === null) return 'login';
  return canMake ? 'make' : null;
}

export function privateOwned(yours: readonly { name: string; owner?: boolean; public?: boolean }[]): string | null {
  return yours.find((server) => server.owner === true && server.public === false)?.name ?? null;
}
