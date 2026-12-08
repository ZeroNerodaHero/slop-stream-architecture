import { clsx, type ClassValue } from 'clsx';
import { extendTailwindMerge, validators } from 'tailwind-merge';

const twMerge = extendTailwindMerge({
  override: {
    classGroups: {
      'outline-w': [{ outline: [validators.isNumber, validators.isArbitraryVariableLength, validators.isArbitraryLength] }]
    }
  },
  extend: {
    theme: { radius: ['panel', 'control', 'bubble', 'avatar', 'card', 'emote'] },
    classGroups: { 'outline-style': [{ outline: [''] }] }
  }
});

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}
