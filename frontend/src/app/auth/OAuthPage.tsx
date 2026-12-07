import { useAtomValue } from 'jotai';
import { type FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import { RiCheckLine, RiCloseLine, RiTimeLine } from '@remixicon/react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';

import { api, ApiError, messageOf } from '@/infra/api';
import { meAtom, reloadMe } from '@/infra/atoms/auth-atoms';
import { identityChanged } from '@/infra/atoms/profile-atoms';
import { openUserModal } from '@/infra/atoms/user-modal-atoms';
import { DESKTOP_TOKEN } from '@/infra/desktop/login';
import { checkNames, mayClaim, type NameAnswer, nameStateOf, type NameState, typedName } from '@/infra/name-check';
import { cleanName, isValidName } from '@/infra/names';
import { providerLabel, takeReturn } from '@/infra/oauth';
import { Button, buttonClassName } from '@/shared-components/Button';
import { PageFrame } from '@/shared-components/PageFrame';
import { GeneratedAvatar } from '@/shared-components/GeneratedAvatar';
import { Tooltip } from '@/shared-components/Tooltip';
import { useTurnstile } from '@/shared-components/Turnstile';
import { INPUT } from '@/shared-components/input';
import { BUTTON, Status } from '@/shared-components/user-modal/parts';
import { cn } from '@/utils/cn';

const label = providerLabel;

function useGoBack() {
  const navigate = useNavigate();
  return useCallback(() => {
    const back = takeReturn();
    navigate(back.path, { replace: true });
    if (back.settings) openUserModal('security');
  }, [navigate]);
}

interface DesktopHandoff {
  code: string;
  state: string;
  next: 'done' | 'pick';
}

function readDesktop(hash: string): DesktopHandoff | 'bad' | null {
  const f = new URLSearchParams(hash.replace(/^#/, ''));
  if (!f.has('desktop')) return null;
  const code = f.get('desktop') ?? '';
  const state = f.get('state') ?? '';
  const next = f.get('next');
  if (!DESKTOP_TOKEN.test(code) || !DESKTOP_TOKEN.test(state) || (next !== 'done' && next !== 'pick')) return 'bad';
  return { code, state, next };
}

function BackToApp({ code, state, next }: DesktopHandoff) {
  const href = `nodentity://auth?code=${code}&state=${state}`;
  const opened = useRef(false);
  const open = useCallback(() => window.location.assign(href), [href]);

  useEffect(() => {
    if (opened.current) return;
    opened.current = true;
    open();
  }, [open]);

  return (
    <PageFrame title={next === 'pick' ? 'almost there' : 'signed in'}>
      <p id="oauth-desktop" className="text-textSecondary">
        {next === 'pick' ? 'return to the app to finish signing up' : 'signed in, return to the app'}
      </p>
      <p className="mt-4">
        <Button id="oauth-open-app" variant="primary" onClick={open}>
          open app
        </Button>
      </p>
    </PageFrame>
  );
}

export function OAuthPage() {
  const [params] = useSearchParams();
  const { hash } = useLocation();
  const me = useAtomValue(meAtom);
  const goBack = useGoBack();
  const desktop = readDesktop(hash);
  const error = desktop === 'bad' ? '' : params.get('error');
  const done = params.get('done');
  const linked = params.get('linked');
  const pick = params.get('pick');

  useEffect(() => {
    if (done === null && linked === null) return;
    void reloadMe().then(() => {
      identityChanged('login');
      goBack();
    });
  }, [done, linked, goBack]);

  if (error !== null) {
    return (
      <PageFrame title={me ? 'link' : 'log in'}>
        <p id="oauth-error" className="text-decrease">
          {error || 'that did not work. try again'}
        </p>
        <p className="mt-4">
          {me ? (
            <Button id="oauth-back" size="sm" onClick={goBack}>
              back to where you were
            </Button>
          ) : (
            <Link to="/login" className={buttonClassName('secondary', undefined, 'sm')}>
              back to log in
            </Link>
          )}
        </p>
      </PageFrame>
    );
  }
  if (desktop && desktop !== 'bad') return <BackToApp {...desktop} />;
  if (linked !== null) {
    return (
      <PageFrame title="linked">
        <p id="oauth-linked">you can log in with {label(linked)} now, and your name is verified. taking you back…</p>
      </PageFrame>
    );
  }
  if (pick !== null) return <PickName />;
  return (
    <PageFrame title="log in">
      <p className="text-textSecondary">logging you in…</p>
    </PageFrame>
  );
}

const SCREEN = 'fixed inset-0 z-[60] flex flex-col overflow-y-auto bg-background text-textPrimary';
const FACE = 'h-[148px] w-[148px] text-5xl max-md:h-[120px] max-md:w-[120px]';
const COOLDOWN = '30 day cooldown on name changes';

function CloseScreen({ onClose }: { onClose: () => void }) {
  return (
    <div className="flex shrink-0 justify-end p-4">
      <Tooltip content="close" at="left">
        <button
          id="oauth-close"
          type="button"
          aria-label="close"
          onClick={onClose}
          className="flex h-8 w-8 items-center justify-center rounded-control border border-primaryStroke bg-backgroundSecondary text-textSecondary transition-colors duration-150 hover:border-primaryBlue hover:text-primaryBlue focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-primaryBlue max-md:h-11 max-md:w-11"
        >
          <RiCloseLine aria-hidden size={18} />
        </button>
      </Tooltip>
    </div>
  );
}

function WatchUrl({ name }: { name: string }) {
  return (
    <p id="oauth-url" className="mt-6 max-w-full break-all text-center text-[28px] leading-tight max-md:text-[22px]">
      <span className="text-textTertiary">{location.host}/watch/</span>
      <span className="font-semibold text-primaryBlue">{name}</span>
    </p>
  );
}

function useNameState(wanted: string, takenOnClaim: string | null): NameState {
  const [answer, setAnswer] = useState<NameAnswer | null>(null);
  const checker = useRef<ReturnType<typeof checkNames> | null>(null);

  useEffect(() => {
    const c = checkNames((n) => api.nameFree(n).then((r) => r.free), setAnswer);
    checker.current = c;
    return () => c.stop();
  }, []);

  useEffect(() => {
    checker.current?.typed(wanted);
  }, [wanted]);

  return nameStateOf(wanted, answer, takenOnClaim);
}

function PickName() {
  const me = useAtomValue(meAtom);
  const goBack = useGoBack();
  const [name, setName] = useState('');
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const [gone, setGone] = useState(false);
  const [takenOnClaim, setTakenOnClaim] = useState<string | null>(null);
  const [claimed, setClaimed] = useState<string | null>(null);
  const human = useTurnstile('oauth-turnstile');

  useEffect(() => {
    api
      .oauthSignupInfo()
      .then((r) => setName(typedName(r.suggested)))
      .catch((err) => {
        setGone(true);
        setStatus(messageOf(err));
      });
  }, []);

  const wanted = cleanName(name);
  const state = useNameState(wanted, takenOnClaim);
  const ready = !busy && !gone && isValidName(wanted) && mayClaim(wanted, state) && human.ready;

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!ready) return;
    setBusy(true);
    setStatus('');
    const token = human.token;
    human.spent();
    try {
      await api.oauthSignup(wanted, token);
      await reloadMe();
      identityChanged('login');
      setClaimed(wanted);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && /name taken/.test(err.message)) setTakenOnClaim(wanted);
      else setStatus(messageOf(err));
    } finally {
      setBusy(false);
    }
  }

  if (claimed) return <Claimed name={claimed} onLook={goBack} />;

  return (
    <section id="oauth-pick" aria-label="pick your name" className={SCREEN}>
      <CloseScreen onClose={goBack} />
      <form onSubmit={(e) => void submit(e)} className="m-auto flex w-full max-w-[452px] flex-col items-center px-4 pb-20 pt-2">
        <GeneratedAvatar name={wanted} className={FACE} />
        {me && (
          <span id="oauth-second" className="mt-3 text-xs font-semibold text-textTertiary">
            second account
          </span>
        )}
        <WatchUrl name={wanted} />
        <div className="mt-8 flex w-full items-center gap-2 text-sm">
          <label htmlFor="oauth-name" className="font-semibold text-textSecondary">
            name
          </label>
          <span className="text-textTertiary">a-z 0-9 _ -</span>
          <Tooltip content={COOLDOWN}>
            <span
              id="oauth-cooldown"
              role="img"
              aria-label={COOLDOWN}
              tabIndex={0}
              className="ml-auto inline-flex items-center gap-1 text-xs font-semibold tabular-nums text-textTertiary hover:text-textPrimary focus-visible:text-textPrimary"
            >
              30
              <RiTimeLine aria-hidden size={14} />
            </span>
          </Tooltip>
        </div>
        <div className="relative mt-2 w-full">
          <input
            id="oauth-name"
            value={name}
            onChange={(e) => {
              setName(typedName(e.target.value));
              setStatus('');
            }}
            placeholder="one lowercase word"
            autoComplete="username"
            autoCapitalize="off"
            spellCheck={false}
            maxLength={32}
            required
            disabled={gone}
            aria-invalid={state === 'taken' ? true : undefined}
            aria-describedby="oauth-name-state"
            className={cn(
              INPUT,
              'px-3.5 py-2.5 pr-20',
              state === 'free' && 'border-increase focus:border-increase',
              state === 'taken' && 'border-decrease focus:border-decrease'
            )}
          />
          <span
            id="oauth-name-state"
            aria-live="polite"
            className={cn(
              'pointer-events-none absolute right-3.5 top-1/2 flex -translate-y-1/2 items-center gap-1 text-sm font-semibold',
              state === 'free' ? 'text-increase' : 'text-decrease'
            )}
          >
            {state === 'free' && (
              <>
                <RiCheckLine aria-hidden size={16} />
                free
              </>
            )}
            {state === 'taken' && 'taken'}
          </span>
        </div>
        <div className="mt-3 flex w-full flex-col">
          {!gone && human.widget}
          {gone ? (
            <Link to="/login" className={buttonClassName('primary', cn(BUTTON, 'w-full'))}>
              start again
            </Link>
          ) : (
            <Button id="oauth-submit" type="submit" variant="primary" className={cn(BUTTON, 'w-full')} disabled={!ready}>
              claim
            </Button>
          )}
        </div>
        <Status id="oauth-status" text={status} />
      </form>
    </section>
  );
}

function Claimed({ name, onLook }: { name: string; onLook: () => void }) {
  return (
    <section id="oauth-done" aria-label={name} className={SCREEN}>
      <div className="m-auto flex w-full max-w-[452px] flex-col items-center px-4 py-10">
        <GeneratedAvatar name={name} className={FACE} />
        <p className="mt-6 max-w-full break-all text-center text-[28px] font-semibold leading-tight text-primaryBlue max-md:text-[24px]">{name}</p>
        <p className="mt-2 max-w-full break-all text-center text-sm text-textTertiary">
          {location.host}/watch/{name}
        </p>
        <div className="mt-6 grid w-full grid-cols-2 gap-3">
          <Button id="oauth-look" variant="secondary" className={BUTTON} onClick={onLook}>
            look around
          </Button>
          <Link id="oauth-go-live" to="/live" replace className={buttonClassName('primary', BUTTON)}>
            go live
          </Link>
        </div>
      </div>
    </section>
  );
}
