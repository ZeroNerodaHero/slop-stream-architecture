export type ComposerIcon = 'lock' | 'key' | 'unlock' | 'spinner' | 'clock' | 'login' | 'ban' | 'picture';

export interface ComposerAction {
  label: string;
  run: () => void;
  busy?: boolean;
  disabled?: boolean;
}

export type ComposerState =
  | { kind: 'ready' }
  | { kind: 'prompt'; icon: ComposerIcon; words: string; action?: ComposerAction }
  | { kind: 'blocked'; icon: ComposerIcon; words: string; action?: ComposerAction; until?: number; tip?: string; tone?: 'neutral' | 'danger' }
  | { kind: 'busy'; words: string };

export type ComposerFlash = { kind: 'error'; words: string; at: number; retry?: () => void } | { kind: 'confirm'; words: string; at: number };

export const READY: ComposerState = { kind: 'ready' };
export const FLASH_MS = 3000;
export const COUNT_FROM = 50;
export const MAX_WORDS = 8;

export function clampWords(text: string, max = MAX_WORDS): string {
  const words = text.trim().split(/\s+/).filter(Boolean);
  return words.length <= max ? words.join(' ') : words.slice(0, max).join(' ');
}

export function flashLive(flash: ComposerFlash | null, now: number): boolean {
  return !!flash && now - flash.at < FLASH_MS;
}

export function countShown(left: number | null | undefined): left is number {
  return typeof left === 'number' && left < COUNT_FROM;
}

export function fieldDisabled(state: ComposerState): boolean {
  return state.kind === 'blocked' || state.kind === 'busy';
}

export function placeholderOf(state: ComposerState, flash: ComposerFlash | null, fallback: string): string {
  if (flash?.kind === 'confirm') return flash.words;
  return state.kind === 'ready' ? fallback : state.words;
}

export type RightSlot = 'send' | 'action' | 'spinner' | 'error';

export function rightSlotOf(state: ComposerState, flash: ComposerFlash | null, empty: boolean): RightSlot {
  if (flash?.kind === 'error') return 'error';
  if (state.kind === 'busy') return 'spinner';
  if (state.kind === 'blocked') return state.action?.busy ? 'spinner' : state.action ? 'action' : 'send';
  if (state.kind === 'prompt' && empty && state.action) return state.action.busy ? 'spinner' : 'action';
  return 'send';
}

export function liveWordsOf(state: ComposerState, flash: ComposerFlash | null, left: number | null | undefined): string {
  const parts: string[] = [];
  if (state.kind !== 'ready') parts.push(state.words);
  if (flash) parts.push(flash.words);
  if (countShown(left)) parts.push(left < 0 ? `${-left} over` : `${left} left`);
  return parts.join('. ');
}

export type DmPrompt = 'setup' | 'unlock' | 'nudge';

export interface DmShieldInput {
  shown: boolean;
  on: boolean;
  state: string;
  peerKey: boolean;
  oneShot?: DmPrompt | null;
}

export function dmShieldPrompt({ shown, on, state, peerKey, oneShot }: DmShieldInput): { kind: DmPrompt; blocked: boolean } | null {
  if (!shown) return null;
  if (on && state === 'off') return { kind: 'setup', blocked: false };
  if (on && state === 'locked') return { kind: 'unlock', blocked: false };
  if (on && state === 'ready' && !peerKey) return { kind: 'nudge', blocked: true };
  return oneShot ? { kind: oneShot, blocked: false } : null;
}

export const DM_PROMPT_WORDS: Record<DmPrompt, { icon: ComposerIcon; action: string; words: (name: string) => string }> = {
  setup: { icon: 'lock', action: 'set up', words: () => 'set up private messages' },
  unlock: { icon: 'key', action: 'unlock', words: () => 'unlock to chat' },
  nudge: { icon: 'unlock', action: 'nudge', words: (name) => `${name} hasn't set up yet` }
};

export function secondsLeft(until: number, now: number): number {
  return Math.max(0, Math.ceil((until - now) / 1000));
}
