import { RiKey2Line } from '@remixicon/react';

import { ConfirmDialog } from '@/shared-components/ConfirmDialog';

export function PasskeyUnsupported({ id, onClose }: { id: string; onClose: () => void }) {
  return (
    <ConfirmDialog
      id={id}
      title="passkeys not supported"
      icon={<RiKey2Line aria-hidden size={20} />}
      closable
      alone
      message="try another browser or device"
      yes="ok"
      onYes={onClose}
      onNo={onClose}
    />
  );
}
