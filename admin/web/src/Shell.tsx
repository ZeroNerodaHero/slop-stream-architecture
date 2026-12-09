import { RiDashboardLine, RiGroupLine, RiSidebarFoldLine, RiSidebarUnfoldLine, RiUserLine } from '@remixicon/react';
import { type ReactNode, useState } from 'react';

import { AdminsIcon } from './Admins';
import { cn } from './cn';
import { Header } from './Header';
import { ICON_BUTTON } from './theme';
import { Tooltip } from './ui';

export type Tab = 'overview' | 'users' | 'groups' | 'admins';

const NAV_KEY = 'admin.nav';

const TABS: { tab: Tab; Icon: typeof RiUserLine }[] = [
  { tab: 'overview', Icon: RiDashboardLine },
  { tab: 'users', Icon: RiUserLine },
  { tab: 'groups', Icon: RiGroupLine },
  { tab: 'admins', Icon: AdminsIcon }
];

function savedRail(): boolean {
  return localStorage.getItem(NAV_KEY) === 'rail';
}

export function Shell({
  name,
  tab,
  onTab,
  onOut,
  onBack,
  onAudit,
  auditOpen,
  children
}: {
  name: string;
  tab: Tab | null;
  onTab: (t: Tab) => void;
  onOut: () => void;
  onBack?: () => void;
  onAudit: () => void;
  auditOpen: boolean;
  children: ReactNode;
}) {
  const [rail, setRail] = useState(savedRail);
  const toggle = () => {
    const next = !rail;
    localStorage.setItem(NAV_KEY, next ? 'rail' : 'full');
    setRail(next);
  };
  const toggleLabel = rail ? 'expand menu' : 'collapse menu';

  return (
    <div className="flex min-h-dvh w-full flex-col gap-4 px-4 py-4 md:px-6">
      <Header
        name={name}
        onOut={onOut}
        onBack={onBack}
        onAudit={onAudit}
        auditOpen={auditOpen}
        menu={
          <Tooltip content={toggleLabel}>
            <button id="nav-toggle" type="button" aria-label={toggleLabel} aria-expanded={!rail} onClick={toggle} className={cn(ICON_BUTTON, 'max-md:hidden')}>
              {rail ? <RiSidebarUnfoldLine aria-hidden size={16} /> : <RiSidebarFoldLine aria-hidden size={16} />}
            </button>
          </Tooltip>
        }
      />
      <div className={cn('flex min-h-0 flex-1 flex-col gap-4 md:grid md:items-start', rail ? 'md:grid-cols-[2.25rem_minmax(0,1fr)]' : 'md:grid-cols-[9rem_minmax(0,1fr)]')}>
        <nav aria-label="admin" className="flex flex-col gap-1 md:sticky md:top-4">
          <div role="tablist" className="flex gap-1 md:flex-col">
            {TABS.map(({ tab: t, Icon }) => (
              <Tooltip key={t} content={rail ? t : null}>
                <button
                  id={`tab-${t}`}
                  role="tab"
                  type="button"
                  aria-selected={tab === t}
                  aria-label={t}
                  onClick={() => onTab(t)}
                  className={cn(
                    'inline-flex h-11 items-center gap-2 rounded-control border px-4 text-sm font-semibold transition-[color,background-color,border-color,transform] duration-100 active:scale-[0.97] motion-reduce:active:scale-100 md:h-9 md:w-full',
                    rail ? 'md:justify-center md:px-0' : 'md:px-3',
                    'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primaryBlue',
                    tab === t ? 'border-primaryBlue bg-primaryBlue/10 text-primaryBlue' : 'border-primaryStroke text-textSecondary hover:bg-backgroundTertiary hover:text-textPrimary'
                  )}
                >
                  <Icon aria-hidden size={16} className="shrink-0 max-md:hidden" />
                  <span className={cn(rail && 'md:sr-only')}>{t}</span>
                </button>
              </Tooltip>
            ))}
          </div>
        </nav>
        <div className="flex min-w-0 flex-col gap-4">{children}</div>
      </div>
    </div>
  );
}
