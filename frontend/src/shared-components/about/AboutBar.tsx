import { createContext, useContext } from 'react';

export interface AboutBarSlots {
  start: HTMLElement | null;
  end: HTMLElement | null;
  compact: boolean;
}

export const AboutBar = createContext<AboutBarSlots | null>(null);

export function useAboutBar(): AboutBarSlots | null {
  return useContext(AboutBar);
}
