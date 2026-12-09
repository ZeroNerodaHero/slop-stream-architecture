import { RiFileList3Line, RiGroupLine, RiUserLine } from '@remixicon/react';
import { type ReactNode, useCallback, useEffect, useState } from 'react';

import { ApiError, AUDIT_EVENT, type AuditEntry, getAudit } from './api';
import { actionWords, actorOf, ago, exact, refused } from './audit-words';
import { cn } from './cn';
import { Header } from './Header';
import { AUDIT_PATH, linkClick, userPath } from './nav';
import { Face, Tooltip } from './ui';

export type Tab = 'users' | 'groups' | 'audit';

const FEED_ROWS = 8;
const FEED_POLL_MS = 20000;

const TABS: { tab: Tab; Icon: typeof RiUserLine }[] = [
  { tab: 'users', Icon: RiUserLine },
  { tab: 'groups', Icon: RiGroupLine },
  { tab: 'audit', Icon: RiFileList3Line }
];

export function Shell({
  name,
  tab,
  onTab,
  onOut,
  onBack,
  onRefused,
  showFeed,
  children
}: {
  name: string;
  tab: Tab | null;
  onTab: (t: Tab) => void;
  onOut: () => void;
  onBack?: () => void;
  onRefused: () => void;
  showFeed: boolean;
  children: ReactNode;
}) {
  return (
    <div className="mx-auto flex min-h-dvh w-full max-w-[100rem] flex-col gap-4 px-4 py-4 md:px-6">
      <Header name={name} onOut={onOut} onBack={onBack} />
      <div className="flex min-h-0 flex-1 flex-col gap-4 md:grid md:grid-cols-[9rem_minmax(0,1fr)] md:items-start xl:grid-cols-[9rem_minmax(0,1fr)_17rem]">
        <nav aria-label="admin" className="md:sticky md:top-4">
          <div role="tablist" aria-orientation="vertical" className="flex gap-1 md:flex-col">
            {TABS.map(({ tab: t, Icon }) => (
              <button
                key={t}
                id={`tab-${t}`}
                role="tab"
                type="button"
                aria-selected={tab === t}
                onClick={() => onTab(t)}
                className={cn(
                  'inline-flex h-11 items-center gap-2 rounded-control border px-4 text-sm font-semibold transition-[color,background-color,border-color,transform] duration-100 active:scale-[0.97] motion-reduce:active:scale-100 md:h-9 md:w-full md:px-3',
                  'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primaryBlue',
                  tab === t ? 'border-primaryBlue bg-primaryBlue/10 text-primaryBlue' : 'border-primaryStroke text-textSecondary hover:bg-backgroundTertiary hover:text-textPrimary'
                )}
              >
                <Icon aria-hidden size={16} className="max-md:hidden" />
                {t}
              </button>
            ))}
          </div>
        </nav>
        <div className="flex min-w-0 flex-col gap-4">{children}</div>
        {showFeed && <Feed onRefused={onRefused} />}
      </div>
    </div>
  );
}

function Feed({ onRefused }: { onRefused: () => void }) {
  const [rows, setRows] = useState<AuditEntry[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  const load = useCallback(() => {
    getAudit({ kind: 'changes' })
      .then((p) => {
        setRows(p.rows.slice(0, FEED_ROWS));
        setFailed(false);
        setNow(Date.now());
      })
      .catch((err: unknown) => {
        if (err instanceof ApiError && err.status === 403) return onRefused();
        setFailed(true);
      });
  }, [onRefused]);

  useEffect(() => {
    load();
    const tick = window.setInterval(() => {
      if (document.visibilityState === 'visible') load();
    }, FEED_POLL_MS);
    window.addEventListener(AUDIT_EVENT, load);
    return () => {
      window.clearInterval(tick);
      window.removeEventListener(AUDIT_EVENT, load);
    };
  }, [load]);

  return (
    <aside id="feed" aria-labelledby="feed-title" className="hidden flex-col gap-2 rounded-panel border border-primaryStroke bg-backgroundSecondary p-3 xl:sticky xl:top-4 xl:flex">
      <div className="flex items-center gap-2">
        <h2 id="feed-title" className="flex-1 text-sm font-semibold text-textPrimary">
          recent admin changes
        </h2>
        <a id="feed-all" href={AUDIT_PATH} onClick={linkClick(AUDIT_PATH)} className="text-xs font-semibold text-primaryBlue hover:text-primaryBlueHover">
          see all
        </a>
      </div>
      {failed && <p className="text-sm text-decrease">log not loading</p>}
      {rows && !rows.length && <p className="text-sm text-textTertiary">nothing logged yet</p>}
      {rows && rows.length > 0 && (
        <ul className="flex flex-col">
          {rows.map((a) => (
            <li key={a.id} className="border-b border-primaryStroke last:border-b-0">
              <FeedRow a={a} now={now} />
            </li>
          ))}
        </ul>
      )}
    </aside>
  );
}

function FeedRow({ a, now }: { a: AuditEntry; now: number }) {
  const body = (
    <>
      <span className="flex items-center gap-2">
        <span className={cn('min-w-0 flex-1 truncate text-sm font-semibold', refused(a) ? 'text-decrease' : 'text-textPrimary')}>
          {actionWords(a)}
          {a.action === 'groups_cap.refused' && ' refused'}
        </span>
        <Tooltip content={exact(a.at)}>
          <span className="shrink-0 text-xs tabular-nums text-textTertiary">{ago(a.at, now)}</span>
        </Tooltip>
      </span>
      <span className="flex min-w-0 items-center gap-1.5 text-xs text-textSecondary">
        <span className="truncate">{actorOf(a)}</span>
        {a.target_name && (
          <>
            <span aria-hidden className="text-textTertiary">
              →
            </span>
            <Face name={a.target_name} src={null} size={16} />
            <span className="truncate">{a.target_name}</span>
          </>
        )}
      </span>
    </>
  );
  const row = 'flex flex-col gap-0.5 px-1 py-2';
  if (!a.target_id) return <div className={row}>{body}</div>;
  const path = userPath(a.target_id);
  return (
    <a href={path} onClick={linkClick(path)} className={cn(row, 'feed-row hover:bg-backgroundTertiary focus-visible:outline focus-visible:outline-2 focus-visible:outline-primaryBlue')}>
      {body}
    </a>
  );
}
