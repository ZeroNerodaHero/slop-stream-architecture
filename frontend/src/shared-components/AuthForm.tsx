import { RiCheckLine } from '@remixicon/react';
import { useAtomValue } from 'jotai';
import { type FormEvent, useEffect, useRef, useState } from 'react';

import { api } from '@/infra/api';
import { authBusyAtom, authErrorAtom, clearAuthError, login, meAtom, register } from '@/infra/atoms/auth-atoms';
import { authenticate, intentOf, submitLabel } from '@/infra/auth-intent';
import { checkNames, type NameAnswer, nameStateOf } from '@/infra/name-check';
import { identityChanged } from '@/infra/atoms/profile-atoms';
import { passwordChecks, passwordOk } from '@/infra/password';
import { Button } from '@/shared-components/Button';
import { OAuthButtons } from '@/shared-components/OAuthButtons';
import { PasskeySignIn } from '@/shared-components/PasskeySignIn';
import { useTurnstile } from '@/shared-components/Turnstile';
import { INPUT } from '@/shared-components/input';
import { NoticeDialog } from '@/shared-components/NoticeDialog';
import { BUTTON } from '@/shared-components/user-modal/parts';
import { cn } from '@/utils/cn';

interface AuthFormProps {
  onDone: () => void;
}

const FIELD = 'px-3 py-2.5';

export function AuthForm({ onDone }: AuthFormProps) {
  const me = useAtomValue(meAtom);
  const busy = useAtomValue(authBusyAtom);
  const error = useAtomValue(authErrorAtom);
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [show, setShow] = useState(false);
  const [answer, setAnswer] = useState<NameAnswer | null>(null);
  const [raced, setRaced] = useState<string | null>(null);
  const [round, setRound] = useState(0);
  const checker = useRef<ReturnType<typeof checkNames> | null>(null);
  const waiting = useRef<((token: string | undefined) => void) | null>(null);
  const human = useTurnstile('auth-turnstile');
  const intent = intentOf(nameStateOf(name, answer, raced));
  const checks = intent === 'signup' ? passwordChecks(password) : null;
  const unmet = checks !== null && !passwordOk(checks);

  useEffect(() => {
    clearAuthError();
    const c = checkNames((n) => api.nameFree(n).then((r) => r.free), setAnswer);
    checker.current = c;
    return () => c.stop();
  }, []);

  useEffect(() => {
    checker.current?.typed(name);
  }, [name]);

  useEffect(() => {
    if (!human.ready || !waiting.current) return;
    const resolve = waiting.current;
    waiting.current = null;
    resolve(human.token);
  }, [human.ready, human.token, round]);

  function freshToken(): Promise<string | undefined> {
    return new Promise((resolve) => {
      waiting.current = resolve;
      setRound((r) => r + 1);
    });
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy || unmet || !human.ready) return;
    const token = human.token;
    const spend = () => human.spent();
    const outcome = await authenticate(intent, {
      free: () =>
        api
          .nameFree(name)
          .then((r) => {
            setAnswer({ name, free: r.free });
            return r.free;
          })
          .catch(() => false),
      login: () => login(name, password, token).finally(spend),
      register: () => register(name, password, token).finally(spend),
      loginAgain: async () => {
        setRaced(name);
        return login(name, password, await freshToken()).finally(spend);
      },
      passwordOk: intent === 'signup' || passwordOk(passwordChecks(password))
    });
    if (outcome.done) {
      identityChanged('login');
      onDone();
    }
  }

  if (me) {
    return (
      <div className="mt-4 flex flex-wrap items-center gap-3">
        <p className="text-base text-textSecondary">
          you are logged in as <span className="font-semibold text-textPrimary">{me}</span>.
        </p>
        <Button size="sm" variant="outline" onClick={onDone}>
          carry on
        </Button>
      </div>
    );
  }

  return (
    <form onSubmit={(e) => void submit(e)} className="mt-4 flex flex-col gap-3">
      <OAuthButtons />
      <input
        id="auth-name"
        name="username"
        aria-label="username"
        value={name}
        onChange={(e) => {
          setName(
            e.target.value
              .toLowerCase()
              .replace(/[^a-z0-9_-]/g, '')
              .slice(0, 32)
          );
          clearAuthError();
        }}
        placeholder="username"
        autoComplete="username"
        autoCapitalize="off"
        spellCheck={false}
        maxLength={32}
        required
        className={cn(INPUT, FIELD)}
      />

      <div className="flex flex-col gap-1">
        <div className="relative">
          <input
            id="auth-password"
            name="password"
            aria-label="password"
            placeholder="password"
            type={show ? 'text' : 'password'}
            value={password}
            onChange={(e) => {
              setPassword(e.target.value);
              clearAuthError();
            }}
            autoComplete={intent === 'signup' ? 'new-password' : 'current-password'}
            minLength={intent === 'signup' ? 8 : undefined}
            maxLength={128}
            required
            aria-invalid={(password && unmet) || error ? true : undefined}
            aria-describedby={checks ? 'auth-password-rules' : undefined}
            className={cn(INPUT, FIELD, 'pr-16', error && 'border-decrease focus:border-decrease')}
          />
          {password && (
            <button
              id="auth-show"
              type="button"
              onClick={() => setShow((s) => !s)}
              className="absolute right-3 top-1/2 -translate-y-1/2 text-sm text-textSecondary underline-offset-2 hover:underline"
            >
              {show ? 'hide' : 'show'}
            </button>
          )}
        </div>
        {checks && (
          <ul id="auth-password-rules" aria-live="polite" className="flex flex-col gap-0.5">
            <Rule ok={checks.length}>8–128 characters</Rule>
            <Rule ok={checks.number}>a number</Rule>
            <Rule ok={checks.symbol}>a symbol</Rule>
          </ul>
        )}
      </div>
      {error && <NoticeDialog id="auth-error" title={intent === 'signup' ? 'not signed up' : 'not logged in'} message={error} onClose={clearAuthError} />}

      <div className="flex flex-col">
        {human.widget}
        <Button
          id="auth-submit"
          type="submit"
          variant="primary"
          data-intent={intent ?? 'continue'}
          className={cn(BUTTON, 'w-full')}
          disabled={busy || !name || !password || unmet || !human.ready}
        >
          {submitLabel(intent)}
        </Button>
      </div>
      <PasskeySignIn
        onDone={() => {
          identityChanged('login');
          onDone();
        }}
      />
    </form>
  );
}

function Rule({ ok, children }: { ok: boolean; children: string }) {
  return (
    <li className={`flex items-center gap-2 text-sm leading-5 ${ok ? 'text-textPrimary' : 'text-textSecondary'}`}>
      <span
        role="img"
        aria-label={ok ? 'met' : 'not yet'}
        className={`flex h-4 w-4 shrink-0 items-center justify-center border transition-colors duration-150 soft:rounded-[3px] bubble:rounded-[5px] ${
          ok ? 'border-primaryBlue bg-primaryBlue text-background' : 'border-primaryStroke bg-background'
        }`}
      >
        {ok && <RiCheckLine aria-hidden size={12} />}
      </span>
      {children}
    </li>
  );
}
