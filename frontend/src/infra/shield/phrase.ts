import { generateMnemonic, validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';

export const WORDS = 12;
export const CONFIRM = 3;

export const newPhrase = (): string => generateMnemonic(wordlist, 128);

export const normalize = (phrase: string): string => phrase.normalize('NFKD').toLowerCase().replace(/\s+/g, ' ').trim();

export const validate = (phrase: string): boolean => {
  const clean = normalize(phrase);
  return clean.split(' ').length === WORDS && validateMnemonic(clean, wordlist);
};

export const isWord = (word: string): boolean => wordlist.includes(normalize(word));

export const suggest = (prefix: string, max = 6): string[] => {
  const p = normalize(prefix);
  if (!p) return [];
  return wordlist.filter((w) => w.startsWith(p)).slice(0, max);
};

export const confirmPositions = (count = CONFIRM, words = WORDS): number[] => {
  const picked = new Set<number>();
  const draw = new Uint32Array(1);
  while (picked.size < count) {
    crypto.getRandomValues(draw);
    picked.add((draw[0] ?? 0) % words);
  }
  return [...picked].sort((a, b) => a - b);
};
