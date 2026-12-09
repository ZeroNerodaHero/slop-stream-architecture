import { type FormEvent, useCallback, useEffect, useRef, useState } from 'react';

import { Admins } from './Admins';
import { ApiError, getMe, logIn, logOut } from './api';
import { AuditPanel } from './Audit';
import { GroupPage } from './GroupPage';
import { go, isAuditPath, useRoute } from './nav';
import { Overview } from './Overview';
import { type Kind, Search } from './Search';
import { Shell, type Tab } from './Shell';
import { ThemeToggle } from './theme';
import { Button } from './ui';
import { UserPage } from './UserPage';

type State = { kind: 'loading' } | { kind: 'failed' } | { kind: 'out' } | { kind: 'in'; user: string };

export function App() {
  const [state, setState] = useState<State>({ kind: 'loading' });
  const route = useRoute();
  const [kind, setKind] = useState<Kind>('users');
  const [auditOpen, setAuditOpen] = useState(() => isAuditPath(window.location.pathname));
  const shownPath = useRef(window.location.pathname);

  useEffect(() => {
    if (isAuditPath(window.location.pathname)) window.history.replaceState(null, '', '/');
    shownPath.current = window.location.pathname;
  }, []);

  useEffect(() => {
    if (window.location.pathname === shownPath.current) return;
    shownPath.current = window.location.pathname;
    setAuditOpen(false);
  }, [route]);

  const refresh = useCallback(() => {
    getMe()
      .then((me) => setState(me.user ? { kind: 'in', user: me.user } : { kind: 'out' }))
      .catch(() => setState({ kind: 'failed' }));
  }, []);

  useEffect(refresh, [refresh]);

  useEffect(() => {
    if (route.kind === 'search') setKind(route.list);
  }, [route]);

  const out = () => {
    logOut().finally(refresh);
  };

  if (state.kind === 'failed') {
    return (
      <Centered>
        <p className="text-sm text-decrease">admin is not answering</p>
        <Button onClick={refresh}>retry</Button>
      </Centered>
    );
  }
  if (state.kind === 'loading') {
    return (
      <Centered>
        <p id="loading" className="text-sm text-textSecondary">
          loading
        </p>
      </Centered>
    );
  }
  if (state.kind === 'out') return <LoginForm onIn={(user) => setState({ kind: 'in', user })} />;
  const tab: Tab = route.kind === 'group' ? 'groups' : route.kind === 'user' ? 'users' : route.kind === 'search' ? route.list : route.kind === 'admins' ? 'admins' : 'overview';
  const shownKind: Kind = route.kind === 'search' ? route.list : kind;
  const pick = (t: Tab) => {
    if (t === 'users' || t === 'groups') setKind(t);
    go(t === 'overview' ? '/' : `/${t}`);
  };
  return (
    <Shell
      name={state.user}
      tab={tab}
      onTab={pick}
      onOut={out}
      onBack={route.kind === 'user' ? () => go('/users') : route.kind === 'group' ? () => go('/groups') : undefined}
      onAudit={() => setAuditOpen((v) => !v)}
      auditOpen={auditOpen}
    >
      <Overview onRefused={refresh} hidden={route.kind !== 'overview'} />
      <Search kind={shownKind} onRefused={refresh} hidden={route.kind !== 'search'} />
      {route.kind === 'user' && <UserPage id={route.id} onRefused={refresh} />}
      {route.kind === 'group' && <GroupPage key={route.name} slug={route.name} onRefused={refresh} />}
      {route.kind === 'admins' && <Admins onRefused={refresh} />}
      <AuditPanel open={auditOpen} onClose={() => setAuditOpen(false)} onRefused={refresh} />
    </Shell>
  );
}

function Centered({ children }: { children: React.ReactNode }) {
  return <main className="mx-auto flex min-h-dvh w-full max-w-xs flex-col items-center justify-center gap-4 px-6">{children}</main>;
}

const FIELD = 'h-11 w-full rounded-control border border-primaryStroke bg-backgroundSecondary px-3 text-sm text-textPrimary placeholder:text-textTertiary aria-[invalid=true]:border-decrease';

function LoginForm({ onIn }: { onIn: (user: string) => void }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!username || !password || busy) return;
    setBusy(true);
    setError(null);
    logIn(username, password)
      .then((me) => (me.user ? onIn(me.user) : setError('something went wrong')))
      .catch((err: unknown) => {
        setError(err instanceof ApiError ? err.message : 'something went wrong');
        setPassword('');
      })
      .finally(() => setBusy(false));
  };

  return (
    <Centered>
      <form id="login" onSubmit={submit} className="flex w-full flex-col gap-3">
        <div className="flex items-center justify-between">
          <h1 className="text-xl font-semibold">admin</h1>
          <ThemeToggle />
        </div>
        <label htmlFor="login-username" className="sr-only">
          username
        </label>
        <input
          id="login-username"
          type="text"
          autoComplete="username"
          autoCapitalize="none"
          spellCheck={false}
          autoFocus
          placeholder="username"
          value={username}
          onChange={(e) => setUsername(e.target.value)}
          aria-invalid={error ? true : undefined}
          className={FIELD}
        />
        <label htmlFor="login-password" className="sr-only">
          password
        </label>
        <input
          id="login-password"
          type="password"
          autoComplete="current-password"
          placeholder="password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          aria-invalid={error ? true : undefined}
          className={FIELD}
        />
        <Button type="submit" variant="primary" size="md" disabled={!username || !password || busy}>
          log in
        </Button>
        <p id="login-error" aria-live="polite" className="min-h-5 text-sm text-decrease">
          {error}
        </p>
      </form>
    </Centered>
  );
}
