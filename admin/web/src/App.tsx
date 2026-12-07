import { type FormEvent, useCallback, useEffect, useState } from 'react';

import { ApiError, ENTER_URL, getMe, logOut, type Me, openGate } from './api';
import { buttonClass, Button } from './ui';
import { Search } from './Search';

export function App() {
  const [me, setMe] = useState<Me | null>(null);
  const [failed, setFailed] = useState(false);

  const refresh = useCallback(() => {
    setFailed(false);
    getMe()
      .then(setMe)
      .catch(() => setFailed(true));
  }, []);

  useEffect(refresh, [refresh]);

  const out = () => {
    logOut().finally(refresh);
  };

  if (failed) {
    return (
      <Centered>
        <p className="text-sm text-decrease">admin is not answering</p>
        <Button onClick={refresh}>retry</Button>
      </Centered>
    );
  }
  if (!me) return <Centered><p id="loading" className="text-sm text-textSecondary">loading</p></Centered>;
  if (!me.gate) return <Gate onOpen={refresh} />;
  if (!me.user) {
    return (
      <Centered>
        <h1 className="text-xl font-semibold">admin</h1>
        <a id="enter" href={ENTER_URL} className={buttonClass('primary', 'md', 'w-full')}>
          log in with nodentity
        </a>
      </Centered>
    );
  }
  if (!me.admin) {
    return (
      <Centered>
        <p id="refused" className="text-sm text-decrease">admins only</p>
        <Button onClick={out}>log out</Button>
      </Centered>
    );
  }
  return <Search name={me.user.name ?? ''} onOut={out} onRefused={refresh} />;
}

function Centered({ children }: { children: React.ReactNode }) {
  return <main className="mx-auto flex min-h-dvh w-full max-w-xs flex-col items-center justify-center gap-4 px-6">{children}</main>;
}

function Gate({ onOpen }: { onOpen: () => void }) {
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!password || busy) return;
    setBusy(true);
    setError(null);
    openGate(password)
      .then(onOpen)
      .catch((err: unknown) => setError(err instanceof ApiError ? err.message : 'something went wrong'))
      .finally(() => setBusy(false));
  };

  return (
    <Centered>
      <form id="gate" onSubmit={submit} className="flex w-full flex-col gap-3">
        <h1 className="text-xl font-semibold">admin</h1>
        <label htmlFor="gate-password" className="sr-only">
          password
        </label>
        <input
          id="gate-password"
          type="password"
          autoComplete="current-password"
          autoFocus
          placeholder="password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          aria-invalid={error ? true : undefined}
          className="h-11 w-full rounded-control border border-primaryStroke bg-backgroundSecondary px-3 text-sm text-textPrimary placeholder:text-textTertiary aria-[invalid=true]:border-decrease"
        />
        <Button type="submit" variant="primary" size="md" disabled={!password || busy}>
          enter
        </Button>
        <p id="gate-error" aria-live="polite" className="min-h-5 text-sm text-decrease">
          {error}
        </p>
      </form>
    </Centered>
  );
}
