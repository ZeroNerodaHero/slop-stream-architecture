import { RiErrorWarningLine } from '@remixicon/react';
import type { ReactNode } from 'react';

import { ConfirmDialog } from '@/shared-components/ConfirmDialog';

interface NoticeDialogProps {
  id: string;
  title: string;
  message?: string;
  icon?: ReactNode;
  onClose: () => void;
}

export function noticeParts(text: string): { title: string; message?: string } {
  const at = text.indexOf(': ');
  if (at <= 0) return { title: text };
  return { title: text.slice(0, at), message: text.slice(at + 2) || undefined };
}

export function NoticeDialog({ id, title, message, icon, onClose }: NoticeDialogProps) {
  return (
    <ConfirmDialog
      id={id}
      title={title}
      icon={icon ?? <RiErrorWarningLine aria-hidden size={20} />}
      closable
      alone
      message={message}
      yes="ok"
      onYes={onClose}
      onNo={onClose}
    />
  );
}

export function TextNotice({ id, text, onClose }: { id: string; text: string; onClose: () => void }) {
  if (!text) return null;
  const { title, message } = noticeParts(text);
  return <NoticeDialog id={id} title={title} message={message} onClose={onClose} />;
}
