import { RiKey2Line } from '@remixicon/react';

import { ConfirmDialog } from '@/shared-components/ConfirmDialog';

export function PasskeyNotice({ id, title, word, onClose }: { id: string; title: string; word: string; onClose: () => void }) {
  return (
    <ConfirmDialog id={id} title={title} icon={<RiKey2Line aria-hidden size={20} />} closable alone yes="ok" onYes={onClose} onNo={onClose}>
      <p id={`${id}-word`} className="text-center text-sm text-textSecondary">
        {word}
      </p>
    </ConfirmDialog>
  );
}
