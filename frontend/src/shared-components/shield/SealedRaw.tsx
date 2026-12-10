import { RiLockLine } from '@remixicon/react';
import { useAtomValue } from 'jotai';

import { openUnlockSheet, shieldStateAtom, shieldUnlockOnAtom } from '@/infra/atoms/shield-state';
import { rawSealed, SEALED_ELSEWHERE } from '@/infra/shield/dm-logic';
import { Tooltip } from '@/shared-components/Tooltip';

export function SealedRaw({ sealed }: { sealed: unknown }) {
  const unlockOn = useAtomValue(shieldUnlockOnAtom);
  const shield = useAtomValue(shieldStateAtom);
  const raw = rawSealed(sealed);
  const inner = (
    <>
      <RiLockLine aria-hidden size={12} className="mt-0.5 shrink-0" />
      <span data-raw className="line-clamp-3 min-w-0 break-all font-mono text-xs leading-4">
        {raw}
      </span>
    </>
  );
  if (unlockOn && shield === 'locked') {
    return (
      <Tooltip content={SEALED_ELSEWHERE}>
        <button
          type="button"
          data-lock="locked"
          aria-label={`${SEALED_ELSEWHERE}. tap to unlock`}
          onClick={openUnlockSheet}
          className="flex min-w-0 max-w-full items-start gap-1 rounded-control border border-transparent text-left opacity-75 hover:opacity-100 focus-visible:border-primaryBlue focus-visible:opacity-100 focus-visible:outline-none"
        >
          {inner}
        </button>
      </Tooltip>
    );
  }
  return (
    <Tooltip content={SEALED_ELSEWHERE}>
      <span data-lock="locked" role="img" aria-label={SEALED_ELSEWHERE} className="flex min-w-0 max-w-full items-start gap-1 opacity-75">
        {inner}
      </span>
    </Tooltip>
  );
}
