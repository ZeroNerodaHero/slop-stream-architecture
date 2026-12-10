import { useAtomValue } from 'jotai';

import { openUnlockSheet, shieldStateAtom, shieldUnlockOnAtom } from '@/infra/atoms/shield-state';
import { GROUP_NOKEY, PLACEHOLDER, type SealedState, TAP_TO_UNLOCK } from '@/infra/shield/dm-logic';

export function SealedPlaceholder({ state, group = false }: { state: Exclude<SealedState, 'ok'>; group?: boolean }) {
  const unlockOn = useAtomValue(shieldUnlockOnAtom);
  const shield = useAtomValue(shieldStateAtom);
  if (state === 'locked' && unlockOn && shield === 'locked') {
    return (
      <button
        type="button"
        data-lock={state}
        onClick={openUnlockSheet}
        className="rounded-control border border-transparent text-left text-textTertiary underline-offset-2 hover:text-textPrimary hover:underline focus-visible:border-primaryBlue focus-visible:outline-none"
      >
        {TAP_TO_UNLOCK}
      </button>
    );
  }
  return (
    <span data-lock={state} className="text-textTertiary">
      {group && state === 'nokey' ? GROUP_NOKEY : PLACEHOLDER[state]}
    </span>
  );
}
