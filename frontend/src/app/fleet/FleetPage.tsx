import { useQuery, useQueryClient } from '@tanstack/react-query';
import { type FormEvent, type ReactNode, lazy, Suspense, useEffect, useState } from 'react';

import {
  type ContainerAction,
  type FleetContainer,
  type FleetMe,
  type Machine,
  FleetError,
  STATE_WORD,
  act,
  bytes,
  containers,
  fleetLogin,
  fleetLogout,
  fleetMe,
  machines,
  pct,
  rate,
  seen
} from '@/app/fleet/fleet-api';
import { Button } from '@/shared-components/Button';
import { ConfirmDialog } from '@/shared-components/ConfirmDialog';
import { INPUT } from '@/shared-components/input';
import { NoticeDialog } from '@/shared-components/NoticeDialog';
import { cn } from '@/utils/cn';

const FleetTerminal = lazy(() => import('@/app/fleet/FleetTerminal').then((m) => ({ default: m.FleetTerminal })));

const POLL_MS = 10_000;

const STATE_TONE: Record<Machine['state'], string> = {
  online: 'bg-increase',
  'offline-expected': 'bg-textTertiary',
  unreachable: 'bg-decrease',
  unknown: 'bg-textTertiary'
};

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : 'something went wrong';
}

function Frame({ children, side }: { children: ReactNode; side?: ReactNode }) {
  return (
    <main id="fleet" className="mx-auto flex min-h-screen w-full max-w-5xl flex-col gap-4 px-4 py-6">
      <header className="flex items-center gap-3">
        <h1 className="text-xl font-semibold">fleet</h1>
        <div className="ml-auto flex items-center gap-3">{side}</div>
      </header>
      {children}
    </main>
  );
}

function OnlyOverWireguard() {
  return (
    <Frame>
      <section id="fleet-elsewhere" className="flex flex-col gap-2 rounded-card border border-primaryStroke bg-backgroundSecondary px-5 py-4">
        <p className="font-semibold">fleet is only reachable over wireguard</p>
        <p className="text-textSecondary">pair this computer with ./scripts/pair.sh, then open http://10.66.0.1:4400/fleet</p>
      </section>
    </Frame>
  );
}

function Login({ onIn }: { onIn: (me: FleetMe) => void }) {
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    fleetLogin(name, password, code)
      .then(onIn)
      .catch((err: unknown) => setError(messageOf(err)))
      .finally(() => setBusy(false));
  };
  return (
    <Frame>
      <form id="fleet-login" onSubmit={submit} className="flex max-w-sm flex-col gap-3 rounded-card border border-primaryStroke bg-backgroundSecondary px-5 py-4">
        <p className="text-textSecondary">admins only. the code is the 6 digits from your authenticator app.</p>
        <label htmlFor="fleet-name" className="text-sm font-semibold">
          name
        </label>
        <input id="fleet-name" className={INPUT} placeholder="name" autoComplete="username" value={name} onChange={(e) => setName(e.target.value)} />
        <label htmlFor="fleet-password" className="text-sm font-semibold">
          password
        </label>
        <input
          id="fleet-password"
          className={INPUT}
          placeholder="password"
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
        <label htmlFor="fleet-code" className="text-sm font-semibold">
          code
        </label>
        <input
          id="fleet-code"
          className={INPUT}
          placeholder="code"
          inputMode="numeric"
          autoComplete="one-time-code"
          maxLength={6}
          value={code}
          onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
        />
        {error && <NoticeDialog id="fleet-login-error" title="not logged in" message={error} onClose={() => setError('')} />}
        <Button variant="primary" type="submit" disabled={busy || !name || !password || code.length !== 6}>
          log in
        </Button>
      </form>
    </Frame>
  );
}

function MachineCard({ m, picked, onPick, now }: { m: Machine; picked: boolean; onPick: () => void; now: number }) {
  const mem = m.host?.mem_used && m.host?.mem_total ? `${bytes(m.host.mem_used)} of ${bytes(m.host.mem_total)}` : '—';
  return (
    <button
      type="button"
      id={`fleet-machine-${m.name}`}
      onClick={onPick}
      aria-pressed={picked}
      className={cn(
        'flex flex-col gap-1 rounded-card border bg-backgroundSecondary px-4 py-3 text-left hover:border-secondaryStroke',
        picked ? 'border-primaryBlue' : 'border-primaryStroke'
      )}
    >
      <span className="flex items-center gap-2">
        <span aria-hidden className={cn('h-2 w-2 rounded-avatar', STATE_TONE[m.state])} />
        <span className="font-semibold">{m.name}</span>
        <span className="text-sm text-textSecondary">{STATE_WORD[m.state]}</span>
      </span>
      <span className="text-sm text-textSecondary">
        cpu {pct(m.host?.cpu_pct)} · memory {mem}
      </span>
      <span className="text-sm text-textTertiary">
        {m.ip} · {m.trusted ? 'trusted' : 'not trusted'} · seen {seen(m.last_seen, now)}
      </span>
      {m.services.length > 0 && <span className="text-sm text-textTertiary">routes {m.services.join(', ')}</span>}
    </button>
  );
}

interface Pending {
  c: FleetContainer;
  what: ContainerAction;
}

function Containers({ machine, onShell }: { machine: string; onShell: (c: FleetContainer) => void }) {
  const client = useQueryClient();
  const q = useQuery({ queryKey: ['fleet', 'containers', machine], queryFn: () => containers(machine), refetchInterval: POLL_MS });
  const [pending, setPending] = useState<Pending | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const run = (p: Pending) => {
    setBusy(true);
    setError('');
    act(machine, p.c.id, p.what)
      .then(() => {
        setPending(null);
        void client.invalidateQueries({ queryKey: ['fleet', 'containers', machine] });
      })
      .catch((e: unknown) => setError(messageOf(e)))
      .finally(() => setBusy(false));
  };
  if (q.error) return <p className="text-decrease">{messageOf(q.error)}</p>;
  if (!q.data) return <p className="text-textSecondary">loading</p>;
  return (
    <section id="fleet-containers" aria-label={`containers on ${machine}`} className="overflow-x-auto rounded-card border border-primaryStroke bg-backgroundSecondary">
      <table className="w-full text-sm">
        <thead className="text-left text-textTertiary">
          <tr>
            <th className="px-3 py-2 font-medium">container</th>
            <th className="px-3 py-2 font-medium">status</th>
            <th className="px-3 py-2 font-medium">cpu</th>
            <th className="px-3 py-2 font-medium">memory</th>
            <th className="px-3 py-2 font-medium">network</th>
            <th className="px-3 py-2 font-medium">restarts</th>
            <th className="px-3 py-2" />
          </tr>
        </thead>
        <tbody>
          {q.data.containers.map((c) => {
            const running = c.state === 'running';
            return (
              <tr key={c.id} id={`fleet-container-${c.name}`} className="border-t border-primaryStroke">
                <td className="px-3 py-2 font-semibold">{c.name}</td>
                <td className={cn('px-3 py-2', running ? 'text-increase' : 'text-textSecondary')}>{c.status || c.state}</td>
                <td className="px-3 py-2">{pct(c.cpu_pct)}</td>
                <td className="px-3 py-2">{bytes(c.mem_bytes)}</td>
                <td className="px-3 py-2">
                  {rate(c.rx_bps)} in · {rate(c.tx_bps)} out
                </td>
                <td className="px-3 py-2">{c.restarts ?? '—'}</td>
                <td className="px-3 py-2">
                  <span className="flex justify-end gap-2">
                    {running ? (
                      <>
                        {c.shell && (
                          <Button size="sm" variant="outline" onClick={() => onShell(c)}>
                            shell
                          </Button>
                        )}
                        <Button size="sm" onClick={() => setPending({ c, what: 'restart' })}>
                          restart
                        </Button>
                        <Button size="sm" variant="outline-danger" onClick={() => setPending({ c, what: 'stop' })}>
                          stop
                        </Button>
                      </>
                    ) : (
                      <Button size="sm" variant="outline" disabled={busy} onClick={() => run({ c, what: 'start' })}>
                        start
                      </Button>
                    )}
                  </span>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {error && !pending && <NoticeDialog id="fleet-action-error" title="not started" message={error} onClose={() => setError('')} />}
      {pending && (
        <ConfirmDialog
          id="fleet-confirm"
          title={`${pending.what} ${pending.c.name} on ${machine}?`}
          message={pending.what === 'stop' ? 'it stays stopped until you start it again.' : 'it restarts in a few seconds.'}
          yes={pending.what}
          stayOpen
          busy={busy}
          error={error || undefined}
          onYes={() => run(pending)}
          onNo={() => {
            setPending(null);
            setError('');
          }}
        />
      )}
    </section>
  );
}

function Fleet({ me, onOut }: { me: FleetMe; onOut: () => void }) {
  const q = useQuery({ queryKey: ['fleet', 'machines'], queryFn: machines, refetchInterval: POLL_MS });
  const [picked, setPicked] = useState<string | null>(null);
  const [shell, setShell] = useState<{ machine: string; c: FleetContainer } | null>(null);
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    const t = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 5000);
    return () => clearInterval(t);
  }, []);
  useEffect(() => {
    if (q.error instanceof FleetError && q.error.status === 401) onOut();
  }, [q.error, onOut]);
  const list = q.data?.machines ?? [];
  const current = picked ?? list[0]?.name ?? null;
  const logout = () => void fleetLogout().finally(onOut);
  return (
    <Frame
      side={
        <>
          <span className="text-sm text-textSecondary">{me.name}</span>
          <Button size="sm" onClick={logout}>
            log out
          </Button>
        </>
      }
    >
      {q.error && !(q.error instanceof FleetError && q.error.status === 401) && <p className="text-decrease">{messageOf(q.error)}</p>}
      {q.data && list.length === 0 && <p className="text-textSecondary">nothing is paired yet. run ./scripts/pair.sh on a machine.</p>}
      <div id="fleet-machines" className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {list.map((m) => (
          <MachineCard key={m.name} m={m} now={now} picked={m.name === current} onPick={() => setPicked(m.name)} />
        ))}
      </div>
      {current && <Containers key={current} machine={current} onShell={(c) => setShell({ machine: current, c })} />}
      {shell && (
        <Suspense fallback={<p className="text-textSecondary">loading the terminal</p>}>
          <FleetTerminal key={`${shell.machine}/${shell.c.id}`} machine={shell.machine} container={shell.c.id} label={shell.c.name} onClose={() => setShell(null)} />
        </Suspense>
      )}
    </Frame>
  );
}

export function FleetPage() {
  const [me, setMe] = useState<FleetMe | null | undefined>(undefined);
  useEffect(() => {
    document.title = 'fleet';
    void fleetMe().then(setMe);
  }, []);
  if (me === undefined) return <Frame>{null}</Frame>;
  if (me === null) return <OnlyOverWireguard />;
  if (!me.name) return <Login onIn={setMe} />;
  return <Fleet me={me} onOut={() => setMe({ fleet: true, name: null })} />;
}
