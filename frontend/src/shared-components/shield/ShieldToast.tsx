import { useAtomValue } from 'jotai';
import { useEffect, useRef } from 'react';

import { logoutToastAtom } from '@/infra/atoms/shield-state';
import { store } from '@/infra/store';
import { useStackedWindow } from '@/shared-components/useStackedWindow';

const SHOW_MS = 6000;

export function ShieldToast() {
  const text = useAtomValue(logoutToastAtom);
  const ref = useRef<HTMLDivElement | null>(null);
  useStackedWindow(ref, 'shield-toast', !!text);

  useEffect(() => {
    if (!text) return;
    const timer = window.setTimeout(() => store.set(logoutToastAtom, ''), SHOW_MS);
    return () => window.clearTimeout(timer);
  }, [text]);

  if (!text) return null;
  return (
    <div
      ref={ref}
      id="shield-toast"
      role="status"
      className="fixed bottom-[calc(1rem+env(safe-area-inset-bottom))] left-1/2 max-w-[calc(100vw-2rem)] -translate-x-1/2 rounded-card border border-primaryStroke bg-backgroundSecondary px-4 py-2 text-sm text-textPrimary"
    >
      {text}
    </div>
  );
}
