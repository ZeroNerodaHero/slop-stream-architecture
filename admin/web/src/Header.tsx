import { RiArrowLeftLine, RiHistoryLine } from '@remixicon/react';
import type { ReactNode } from 'react';

import { cn } from './cn';
import { SiteStats } from './SiteStats';
import { ICON_BUTTON, ThemeToggle } from './theme';
import { Button, Tooltip } from './ui';

export function Header({ name, onOut, onBack, onAudit, auditOpen, menu }: { name: string; onOut: () => void; onBack?: () => void; onAudit: () => void; auditOpen: boolean; menu?: ReactNode }) {
  return (
    <header className="flex flex-wrap items-center gap-2 md:flex-nowrap md:gap-3">
      {onBack && (
        <Tooltip content="back to search">
          <button id="back" type="button" aria-label="back to search" onClick={onBack} className={ICON_BUTTON}>
            <RiArrowLeftLine aria-hidden size={16} />
          </button>
        </Tooltip>
      )}
      <h1 className="text-xl font-semibold text-primaryBlue">admin</h1>
      {menu}
      <SiteStats />
      <span className="ml-auto truncate text-sm text-textSecondary" id="who">
        {name}
      </span>
      <ThemeToggle />
      <Tooltip content="audit log">
        <button
          id="audit-open"
          type="button"
          aria-label="audit log"
          aria-haspopup="dialog"
          aria-expanded={auditOpen}
          aria-controls="audit-panel"
          onClick={onAudit}
          className={cn(ICON_BUTTON, auditOpen && 'border-primaryBlue bg-primaryBlue/10 text-primaryBlue hover:text-primaryBlue')}
        >
          <RiHistoryLine aria-hidden size={16} />
        </button>
      </Tooltip>
      <Button id="logout" onClick={onOut}>
        log out
      </Button>
    </header>
  );
}
