export const MOODS = ['heart', 'angry', 'cry', 'laugh', 'shock', 'sleepy', 'starry', 'ok', 'peace'] as const;
export const MASCOTS = ['wave', ...MOODS] as const;
export type Mood = (typeof MOODS)[number];
export type Mascot = (typeof MASCOTS)[number];

export const MASCOT_WORDS = 'waved';
export const MOOD_WORDS = 'sent a mood';

export const isMascot = (value: unknown): value is Mascot => typeof value === 'string' && (MASCOTS as readonly string[]).includes(value);

export const wordsOf = (mascot: Mascot): string => (mascot === 'wave' ? MASCOT_WORDS : MOOD_WORDS);

export function mascotOf(kind: unknown, mascot: unknown): { kind: 'mascot'; mascot: string } | null {
  return kind === 'mascot' && typeof mascot === 'string' && mascot.length > 0 ? { kind: 'mascot', mascot } : null;
}

export function mascotSaid(from: string, me: string | null | undefined, text: string): string {
  return `${from === me ? 'you' : from} ${text || MASCOT_WORDS}`;
}

export function mascotPreview(from: string, me: string | null | undefined, text: string): string {
  return from === me ? mascotSaid(from, me, text) : text || MASCOT_WORDS;
}

export const MOOD_COLUMNS = 3;

export function moodMove(at: number, key: string): number {
  const last = MOODS.length - 1;
  if (key === 'ArrowRight') return Math.min(last, at + 1);
  if (key === 'ArrowLeft') return Math.max(0, at - 1);
  if (key === 'ArrowDown') return at + MOOD_COLUMNS > last ? at : at + MOOD_COLUMNS;
  if (key === 'ArrowUp') return at - MOOD_COLUMNS < 0 ? at : at - MOOD_COLUMNS;
  if (key === 'Home') return 0;
  if (key === 'End') return last;
  return at;
}
