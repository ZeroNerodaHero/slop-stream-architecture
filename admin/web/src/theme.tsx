import { RiMoonLine, RiSunLine } from '@remixicon/react';
import { useState } from 'react';

import { Tooltip } from './ui';

export type Theme = 'dark' | 'paper';

const THEME_KEY = 'admin.theme';

export function savedTheme(): Theme {
  const saved = localStorage.getItem(THEME_KEY);
  if (saved === 'dark' || saved === 'paper') return saved;
  return window.matchMedia('(prefers-color-scheme: light)').matches ? 'paper' : 'dark';
}

export function applyTheme(theme: Theme): void {
  document.documentElement.dataset.theme = theme;
}

export const ICON_BUTTON =
  'inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-control border border-primaryStroke text-textSecondary transition-[color,background-color,border-color,transform] duration-100 hover:bg-backgroundTertiary hover:text-textPrimary active:scale-[0.97] motion-reduce:active:scale-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primaryBlue max-md:h-11 max-md:w-11';

export function ThemeToggle() {
  const [theme, setTheme] = useState<Theme>(savedTheme);
  const next: Theme = theme === 'dark' ? 'paper' : 'dark';
  const label = `${next} theme`;

  return (
    <Tooltip content={label}>
      <button
        id="theme"
        type="button"
        aria-label={label}
        onClick={() => {
          localStorage.setItem(THEME_KEY, next);
          applyTheme(next);
          setTheme(next);
        }}
        className={ICON_BUTTON}
      >
        {theme === 'dark' ? <RiSunLine aria-hidden size={16} /> : <RiMoonLine aria-hidden size={16} />}
      </button>
    </Tooltip>
  );
}
