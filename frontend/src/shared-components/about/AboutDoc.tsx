import { createContext, useContext } from 'react';

import type { AboutBlock } from '@/infra/about-blocks';

import type { PageMeta } from './BlockView';

export interface AboutDocValue {
  blocks: readonly AboutBlock[];
  cols: number;
  pcols: number;
  meta: PageMeta;
  phone?: boolean;
}

export const AboutDoc = createContext<AboutDocValue | null>(null);

export function useAboutDoc(): AboutDocValue | null {
  return useContext(AboutDoc);
}
