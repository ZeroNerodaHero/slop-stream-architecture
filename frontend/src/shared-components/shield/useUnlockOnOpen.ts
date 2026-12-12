import { useAtomValue } from 'jotai';
import { useEffect } from 'react';

import { askUnlockOnOpen, forgetUnlockAsk, passkeyLoginOnAtom, shieldStateAtom } from '@/infra/atoms/shield-state';

export function useUnlockOnOpen(chat: string | null) {
  const state = useAtomValue(shieldStateAtom);
  const on = useAtomValue(passkeyLoginOnAtom);

  useEffect(() => {
    if (chat && on) askUnlockOnOpen(chat);
  }, [chat, state, on]);

  useEffect(() => {
    if (!chat) return;
    return () => forgetUnlockAsk(chat);
  }, [chat]);
}
