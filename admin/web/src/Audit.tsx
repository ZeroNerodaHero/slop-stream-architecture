import { RiCloseLine } from '@remixicon/react';
import { useCallback, useEffect, useRef, useState } from 'react';

import { ApiError, AUDIT_EVENT, type AuditEntry, type AuditKind, getAudit } from './api';
import { actionWords, actorOf, ago, exact, refused } from './audit-words';
import { cn } from './cn';
import { go, linkClick, userPath } from './nav';
import { ICON_BUTTON } from './theme';
import { Button, Chip, Face, Tooltip } from './ui';

const KINDS: { kind: AuditKind | null; label: string }[] = [
  { kind: null, label: 'all' },
  { kind: 'cap', label: 'group cap' },
  { kind: 'login', label: 'logins' },
  { kind: 'admins', label: 'admins' }
];

const TH = 'px-3 py-2 text-left text-xs font-semibold text-textTertiary';
const TD = 'px-3 py-2 align-middle';

function Pick({ id, on, onClick, children }: { id: string; on: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      id={id}
      type="button"
      aria-pressed={on}
      onClick={onClick}
      className={cn(
        'inline-flex h-9 shrink-0 items-center gap-1.5 rounded-control border px-2 text-xs font-semibold transition-[color,background-color,border-color,transform] duration-100 active:scale-[0.97] motion-reduce:active:scale-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primaryBlue md:h-6',
        on ? 'border-primaryBlue bg-primaryBlue text-background hover:border-primaryBlueHover hover:bg-primaryBlueHover' : 'border-primaryStroke text-textSecondary hover:border-secondaryStroke hover:text-textPrimary'
      )}
    >
      {children}
    </button>
  );
}

function rowClick(path: string) {
  return (e: React.MouseEvent<HTMLTableRowElement>) => {
    if (e.defaultPrevented || (e.target as Element).closest('a, button')) return;
    if (window.getSelection()?.toString()) return;
    if (e.button === 1 || (e.button === 0 && (e.metaKey || e.ctrlKey))) {
      window.open(path, '_blank', 'noopener');
      return;
    }
    if (e.button === 0) go(path);
  };
}

export function AuditPanel({ open, onClose, onRefused }: { open: boolean; onClose: () => void; onRefused: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [actor, setActor] = useState<string | null>(null);
  const [kind, setKind] = useState<AuditKind | null>(null);
  const [rows, setRows] = useState<AuditEntry[] | null>(null);
  const [actors, setActors] = useState<string[]>([]);
  const [more, setMore] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const fetchPage = useCallback(
    (before: number | undefined) => {
      setBusy(true);
      setError(null);
      return getAudit({ before, actor: actor ?? undefined, kind: kind ?? undefined })
        .then((p) => {
          setRows((old) => (before && old ? [...old, ...p.rows] : p.rows));
          setActors(p.actors);
          setMore(p.more);
          setNow(Date.now());
        })
        .catch((err: unknown) => {
          if (err instanceof ApiError && err.status === 403) return onRefused();
          setError(err instanceof ApiError ? err.message : 'could not load the log');
        })
        .finally(() => setBusy(false));
    },
    [actor, kind, onRefused]
  );

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) {
      el.showModal();
      el.focus();
    }
    if (!open && el.open) el.close();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    fetchPage(undefined);
    const fresh = () => fetchPage(undefined);
    window.addEventListener(AUDIT_EVENT, fresh);
    return () => window.removeEventListener(AUDIT_EVENT, fresh);
  }, [open, fetchPage]);

  const last = rows?.[rows.length - 1]?.id;

  return (
    <dialog
      ref={ref}
      id="audit-panel"
      tabIndex={-1}
      aria-labelledby="audit-title"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      className="fixed inset-y-0 left-auto right-0 m-0 h-dvh max-h-none w-full max-w-none overflow-y-auto border-0 border-secondaryStroke bg-background p-0 text-textPrimary backdrop:bg-background/70 focus:outline-none md:w-[min(44rem,calc(100vw-4rem))] md:border-l"
    >
      <div className="flex min-h-full flex-col gap-4 p-4 md:p-5">
        <div className="flex items-center gap-2">
          <h2 id="audit-title" className="flex-1 text-base font-semibold">
            audit log
          </h2>
          <Tooltip content="close">
            <button id="audit-close" type="button" aria-label="close" onClick={onClose} className={ICON_BUTTON}>
              <RiCloseLine aria-hidden size={16} />
            </button>
          </Tooltip>
        </div>
        <div id="audit-filters" className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
          <div id="audit-actors" className="flex flex-wrap items-center gap-1.5">
            <span className="text-xs font-semibold text-textTertiary">admin</span>
            <Pick id="audit-actor-all" on={actor === null} onClick={() => setActor(null)}>
              all
            </Pick>
            {actors.map((a) => (
              <Pick key={a} id={`audit-actor-${a}`} on={actor === a} onClick={() => setActor(actor === a ? null : a)}>
                {a}
              </Pick>
            ))}
          </div>
          <div id="audit-kinds" className="flex flex-wrap items-center gap-1.5">
            <span className="text-xs font-semibold text-textTertiary">action</span>
            {KINDS.map((k) => (
              <Pick key={k.label} id={`audit-kind-${k.kind ?? 'all'}`} on={kind === k.kind} onClick={() => setKind(k.kind)}>
                {k.label}
              </Pick>
            ))}
          </div>
        </div>

        <p aria-live="polite" className={cn('text-sm text-decrease', !error && 'sr-only')}>
          {error}
        </p>

        <section aria-busy={busy} className={cn('transition-opacity', busy && 'opacity-60')}>
          {rows && !rows.length && <p className="py-10 text-center text-sm text-textTertiary">nothing logged yet</p>}
          {rows && rows.length > 0 && (
            <div className="overflow-x-auto rounded-card border border-primaryStroke">
              <table id="audit" className="w-full text-sm md:min-w-[640px]">
                <thead className="border-b border-primaryStroke bg-backgroundSecondary">
                  <tr>
                    <th className={TH}>when</th>
                    <th className={TH}>admin</th>
                    <th className={TH}>action</th>
                    <th className={cn(TH, 'max-md:hidden')}>target</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((a) => (
                    <Row key={a.id} a={a} now={now} />
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <footer className="flex items-center justify-end gap-2 pb-2">
          <Button id="audit-more" disabled={!more || busy} onClick={() => fetchPage(last)}>
            load more
          </Button>
        </footer>
      </div>
    </dialog>
  );
}

function Row({ a, now }: { a: AuditEntry; now: number }) {
  const path = a.target_id ? userPath(a.target_id) : null;
  return (
    <tr
      data-id={a.id}
      onClick={path ? rowClick(path) : undefined}
      onAuxClick={path ? rowClick(path) : undefined}
      className={cn('audit-row border-b border-primaryStroke last:border-b-0', path && 'cursor-pointer hover:bg-backgroundSecondary')}
    >
      <td className={cn(TD, 'whitespace-nowrap text-textSecondary')}>
        <Tooltip content={exact(a.at)}>
          <span tabIndex={0} className="tabular-nums">
            {ago(a.at, now)}
          </span>
        </Tooltip>
      </td>
      <td className={cn(TD, 'font-semibold')}>{actorOf(a)}</td>
      <td className={TD}>
        <span className="flex flex-wrap items-center gap-2">
          <span className={cn('audit-action', refused(a) && 'text-decrease')}>{actionWords(a)}</span>
          {(a.action === 'groups_cap.refused' || a.action === 'admin.refused') && <Chip tone="red">refused</Chip>}
        </span>
        {a.target_name && <span className="block text-xs text-textSecondary md:hidden">{a.target_name}</span>}
      </td>
      <td className={cn(TD, 'max-md:hidden')}>
        {path && a.target_name ? (
          <a href={path} onClick={linkClick(path)} className="flex items-center gap-2 font-semibold hover:text-primaryBlue">
            <Face name={a.target_name} src={null} />
            <span className="truncate">{a.target_name}</span>
          </a>
        ) : a.target_name ? (
          <span className="font-semibold">{a.target_name}</span>
        ) : (
          <span className="text-textTertiary">none</span>
        )}
      </td>
    </tr>
  );
}
