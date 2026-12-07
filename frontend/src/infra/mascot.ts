export const MASCOTS = ['wave'] as const;
export type Mascot = (typeof MASCOTS)[number];

export const MASCOT_WORDS = 'waved';

export const isMascot = (value: unknown): value is Mascot => typeof value === 'string' && (MASCOTS as readonly string[]).includes(value);

export function mascotOf(kind: unknown, mascot: unknown): { kind: 'mascot'; mascot: string } | null {
  return kind === 'mascot' && typeof mascot === 'string' && mascot.length > 0 ? { kind: 'mascot', mascot } : null;
}

export function mascotSaid(from: string, me: string | null | undefined, text: string): string {
  return `${from === me ? 'you' : from} ${text || MASCOT_WORDS}`;
}

export function mascotPreview(from: string, me: string | null | undefined, text: string): string {
  return from === me ? mascotSaid(from, me, text) : text || MASCOT_WORDS;
}
