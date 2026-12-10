import { RiLockLine } from '@remixicon/react';

import { Tooltip } from '@/shared-components/Tooltip';

export function SealedMark() {
  return (
    <Tooltip content="private">
      <span role="img" aria-label="private" className="text-textTertiary">
        <RiLockLine aria-hidden size={12} />
      </span>
    </Tooltip>
  );
}
