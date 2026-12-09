import { RiAddLine, RiFileCopyLine, RiShieldUserLine } from '@remixicon/react';
import { type FormEvent, useCallback, useEffect, useRef, useState } from 'react';

import { addAdmin, type AdminList, type AdminRow, ApiError, listAdmins, resetAdmin, revokeAdmin } from './api';
import { cn } from './cn';
import { ago } from './Search';
import { ICON_BUTTON } from './theme';
import { Button, Chip, Confirm, Tooltip } from './ui';

export const AdminsIcon = RiShieldUserLine;

type Pending = { kind: 'add'; name: string } | { kind: 'reset'; row: AdminRow } | { kind: 'revoke'; row: AdminRow };

type Shown = { name: string; password: string };

const TH = 'px-3 py-2 text-left text-xs font-semibold text-textTertiary';
const TD = 'px-3 py-2 align-middle';
const NAME = /^[a-z0-9_-]{2,32}$/;

function exact(at: string): string {
  return new Date(at).toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

function day(at: string): string {
  return new Date(at).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

function When({ at, tip }: { at: string; tip?: string }) {
  return (
    <Tooltip content={tip ? `${tip} · ${exact(at)}` : exact(at)}>
      <span tabIndex={0} className="tabular-nums">
        {ago(at)}
      </span>
    </Tooltip>
  );
}

function confirmText(p: Pending | null): string {
  if (!p) return '';
  if (p.kind === 'add') return `add admin ${p.name}?`;
  if (p.kind === 'reset') return `new password for ${p.row.username}? old one stops working`;
  return `revoke ${p.row.username}? they get logged out`;
}

export function Admins({ onRefused }: { onRefused: () => void }) {
  const [list, setList] = useState<AdminList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [pending, setPending] = useState<Pending | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [shown, setShown] = useState<Shown | null>(null);

  const fail = useCallback(
    (err: unknown, set: (m: string) => void) => {
      if (err instanceof ApiError && err.status === 403) {
        setPending(null);
        onRefused();
        return;
      }
      set(err instanceof ApiError ? err.message : 'something went wrong');
    },
    [onRefused]
  );

  const load = useCallback(() => {
    listAdmins()
      .then((l) => {
        setList(l);
        setError(null);
      })
      .catch((err: unknown) => fail(err, setError));
  }, [fail]);

  useEffect(load, [load]);

  const clean = name.trim().toLowerCase();
  const nameOk = NAME.test(clean);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!nameOk) return;
    setConfirmError(null);
    setPending({ kind: 'add', name: clean });
  };

  const ask = (p: Pending) => {
    setConfirmError(null);
    setPending(p);
  };

  const run = () => {
    const p = pending;
    if (!p || busy) return;
    setBusy(true);
    setConfirmError(null);
    const work: Promise<void> =
      p.kind === 'add'
        ? addAdmin(p.name).then((r) => {
            setName('');
            setShown({ name: r.username, password: r.password });
          })
        : p.kind === 'reset'
          ? resetAdmin(p.row.id).then((r) => setShown({ name: r.username, password: r.password }))
          : revokeAdmin(p.row.id).then(() => undefined);
    work
      .then(() => {
        setPending(null);
        load();
      })
      .catch((err: unknown) => fail(err, setConfirmError))
      .finally(() => setBusy(false));
  };

  return (
    <div id="admins-page" className="flex min-h-0 flex-1 flex-col gap-4">
      <form id="admin-add" onSubmit={submit} className="flex flex-col gap-3 md:flex-row md:items-center">
        <label className="flex-1">
          <span className="sr-only">new admin username</span>
          <input
            id="admin-name"
            type="text"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            maxLength={32}
            value={name}
            placeholder="new admin username"
            onChange={(e) => setName(e.target.value)}
            aria-invalid={name.trim() !== '' && !nameOk ? true : undefined}
            className="h-11 w-full rounded-control border border-primaryStroke bg-backgroundSecondary px-3 text-sm text-textPrimary placeholder:text-textTertiary aria-[invalid=true]:border-decrease md:h-8"
          />
        </label>
        <Button id="admin-add-submit" type="submit" variant="primary" disabled={!nameOk}>
          <RiAddLine aria-hidden size={16} />
          add admin
        </Button>
      </form>
      <p aria-live="polite" className={cn('text-sm', name.trim() !== '' && !nameOk ? 'text-textSecondary' : 'sr-only')}>
        2 to 32 letters, digits, - or _
      </p>

      <p aria-live="polite" className={cn('text-sm text-decrease', !error && 'sr-only')}>
        {error}
      </p>

      {list && <Table list={list} onReset={(row) => ask({ kind: 'reset', row })} onRevoke={(row) => ask({ kind: 'revoke', row })} />}

      <Confirm
        id="admin-confirm"
        open={pending !== null}
        text={confirmText(pending)}
        error={confirmError}
        busy={busy}
        onConfirm={run}
        onCancel={() => {
          setPending(null);
          setConfirmError(null);
        }}
      />
      <PasswordShown shown={shown} onClose={() => setShown(null)} />
    </div>
  );
}

function Table({ list, onReset, onRevoke }: { list: AdminList; onReset: (r: AdminRow) => void; onRevoke: (r: AdminRow) => void }) {
  return (
    <div className="overflow-x-auto rounded-card border border-primaryStroke">
      <table id="admins" className="w-full text-sm md:min-w-[680px]">
        <thead className="border-b border-primaryStroke bg-backgroundSecondary">
          <tr>
            <th className={TH}>username</th>
            <th className={cn(TH, 'max-md:hidden')}>created</th>
            <th className={cn(TH, 'max-md:hidden')}>last login</th>
            <th className={TH}>status</th>
            <th className={cn(TH, 'text-right')}>actions</th>
          </tr>
        </thead>
        <tbody>
          {list.env && (
            <tr id="admin-env" className="border-b border-primaryStroke last:border-b-0">
              <td className={cn(TD, 'font-semibold')}>{list.env}</td>
              <td className={cn(TD, 'text-textTertiary max-md:hidden')}>from .env</td>
              <td className={cn(TD, 'text-textTertiary max-md:hidden')}>not tracked</td>
              <td className={cn(TD, 'whitespace-nowrap')}>
                <Chip tone="blue">env login</Chip>
              </td>
              <td className={cn(TD, 'text-right text-textTertiary')}>none</td>
            </tr>
          )}
          {list.rows.map((r) => {
            const me = r.id === list.me;
            return (
              <tr key={r.id} data-id={r.id} className={cn('admin-row border-b border-primaryStroke last:border-b-0', r.revoked_at && 'text-textTertiary')}>
                <td className={TD}>
                  <span className="flex items-center gap-2">
                    <span className="admin-username truncate font-semibold">{r.username}</span>
                    {me && <Chip>you</Chip>}
                  </span>
                </td>
                <td className={cn(TD, 'whitespace-nowrap text-textSecondary max-md:hidden')}>
                  <Tooltip content={`by ${r.created_by} · ${exact(r.created_at)}`}>
                    <span tabIndex={0}>{day(r.created_at)}</span>
                  </Tooltip>
                </td>
                <td className={cn(TD, 'whitespace-nowrap text-textSecondary max-md:hidden')}>{r.last_login_at ? <When at={r.last_login_at} /> : <span className="text-textTertiary">never</span>}</td>
                <td className={cn(TD, 'whitespace-nowrap')}>
                  {r.revoked_at ? (
                    <Tooltip content={`by ${r.revoked_by ?? 'unknown'} · ${exact(r.revoked_at)}`}>
                      <span tabIndex={0} className="inline-flex">
                        <Chip tone="red">revoked</Chip>
                      </span>
                    </Tooltip>
                  ) : (
                    <Chip tone="green">active</Chip>
                  )}
                </td>
                <td className={TD}>
                  <span className="flex flex-wrap justify-end gap-2">
                    {r.revoked_at ? (
                      <span className="text-textTertiary">none</span>
                    ) : (
                      <>
                        <Button className="admin-reset" onClick={() => onReset(r)}>
                          new password
                        </Button>
                        {!me && (
                          <Button className="admin-revoke text-decrease" onClick={() => onRevoke(r)}>
                            revoke
                          </Button>
                        )}
                      </>
                    )}
                  </span>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function PasswordShown({ shown, onClose }: { shown: Shown | null; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [copied, setCopied] = useState(false);
  const open = shown !== null;

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) el.showModal();
    if (!open && el.open) el.close();
    if (!open) setCopied(false);
  }, [open]);

  const copy = () => {
    if (!shown) return;
    navigator.clipboard?.writeText(shown.password).then(() => setCopied(true));
  };

  return (
    <dialog
      ref={ref}
      id="admin-password"
      aria-labelledby="admin-password-title"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      className="w-[min(26rem,calc(100vw-2rem))] rounded-panel border border-secondaryStroke bg-backgroundSecondary p-4 text-textPrimary backdrop:bg-background/70"
    >
      {shown && (
        <div className="flex flex-col gap-3">
          <p id="admin-password-title" className="text-sm font-semibold">
            password for {shown.name}
          </p>
          <div className="flex items-center gap-2">
            <code id="admin-password-value" className="min-w-0 flex-1 select-all break-all rounded-control border border-primaryStroke bg-background px-3 py-2 font-code text-sm">
              {shown.password}
            </code>
            <Tooltip content={copied ? 'copied' : 'copy password'}>
              <button id="admin-password-copy" type="button" aria-label="copy password" onClick={copy} className={cn(ICON_BUTTON, copied && 'border-primaryBlue text-primaryBlue')}>
                <RiFileCopyLine aria-hidden size={16} />
              </button>
            </Tooltip>
          </div>
          <p className="text-sm text-textSecondary">shown once. copy it now.</p>
          <div className="flex justify-end">
            <Button id="admin-password-done" variant="primary" onClick={onClose}>
              done
            </Button>
          </div>
        </div>
      )}
    </dialog>
  );
}
