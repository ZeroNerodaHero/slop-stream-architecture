import { useEffect, useRef } from 'react';

import { TitleStack } from '@/infra/tab-title';

const stack = new TitleStack(document);

export function useTabTitle(title: string | null): void {
  const entry = useRef<ReturnType<TitleStack['hold']> | null>(null);
  useEffect(() => {
    const held = stack.hold();
    entry.current = held;
    return () => {
      entry.current = null;
      stack.drop(held);
    };
  }, []);
  useEffect(() => {
    if (entry.current) stack.set(entry.current, title);
  }, [title]);
}
