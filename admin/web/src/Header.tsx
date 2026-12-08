import { RiArrowLeftLine } from '@remixicon/react';

import { ICON_BUTTON, ShapeToggle, ThemeToggle } from './theme';
import { Button, Tooltip } from './ui';

export function Header({ name, onOut, onBack }: { name: string; onOut: () => void; onBack?: () => void }) {
  return (
    <header className="flex items-center gap-2 md:gap-3">
      {onBack && (
        <Tooltip content="back to search">
          <button id="back" type="button" aria-label="back to search" onClick={onBack} className={ICON_BUTTON}>
            <RiArrowLeftLine aria-hidden size={16} />
          </button>
        </Tooltip>
      )}
      <h1 className="text-xl font-semibold text-primaryBlue">admin</h1>
      <span className="ml-auto truncate text-sm text-textSecondary" id="who">
        {name}
      </span>
      <ShapeToggle />
      <ThemeToggle />
      <Button id="logout" onClick={onOut}>
        log out
      </Button>
    </header>
  );
}
