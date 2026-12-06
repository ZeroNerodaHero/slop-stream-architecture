import { createContext, type ReactNode, useContext } from 'react';

export type OpenMedia = (key: string, shown?: readonly string[]) => boolean;

export const OpenMediaContext = createContext<OpenMedia | null>(null);
const Flush = createContext(false);

export function MediaFlush({ children }: { children: ReactNode }) {
  return <Flush.Provider value>{children}</Flush.Provider>;
}

export const useMediaFlush = () => useContext(Flush);
export const useOpenMedia = () => useContext(OpenMediaContext);
