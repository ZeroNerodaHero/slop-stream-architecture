import { useAtomValue } from 'jotai';
import { lazy, Suspense, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';

import { meAtom, openAuthDialog } from '@/infra/atoms/auth-atoms';
import { shieldConfigAtom, shieldLinkOnAtom, shieldStateAtom } from '@/infra/atoms/shield-state';
import { Button } from '@/shared-components/Button';
import { PageFrame } from '@/shared-components/PageFrame';

const LinkReceiver = lazy(() => import('@/shared-components/shield/LinkReceiver').then((m) => ({ default: m.LinkReceiver })));
const linkModule = () => import('@/infra/shield/link');

const HOLD_MS = 120_000;

type Held = { fragment: string; at: number } | null;

const readFragment = (): Held => {
  const fragment = window.location.hash.replace(/^#/, '');
  return fragment ? { fragment, at: Date.now() } : null;
};

export function LinkPage() {
  const me = useAtomValue(meAtom);
  const state = useAtomValue(shieldStateAtom);
  const config = useAtomValue(shieldConfigAtom);
  const linkOn = useAtomValue(shieldLinkOnAtom);
  const navigate = useNavigate();
  const [held, setHeld] = useState<Held>(readFragment);
  const [entry, setEntry] = useState<Awaited<ReturnType<typeof parse>> | undefined>(undefined);
  const [expired, setExpired] = useState(false);

  useEffect(() => {
    if (window.location.hash) navigate('/link', { replace: true });
  }, [navigate]);

  const loading = me === undefined || (!!me && state === 'hidden' && (config === null || linkOn));
  const ready = !!me && linkOn && state === 'locked' && entry !== undefined;
  const [linking, setLinking] = useState(false);
  if (ready && !linking) setLinking(true);

  useEffect(() => {
    if (!held || ready) return;
    const timer = setTimeout(
      () => {
        setHeld(null);
        setExpired(true);
      },
      Math.max(0, held.at + HOLD_MS - Date.now())
    );
    return () => clearTimeout(timer);
  }, [held, ready]);

  useEffect(() => {
    let live = true;
    void parse(held?.fragment ?? null).then((got) => live && setEntry(got));
    return () => {
      live = false;
    };
  }, [held]);

  return (
    <PageFrame title="link this phone" titleId="link-title">
      <div id="link-page" className="flex max-w-md flex-col gap-3">
        {loading ? (
          <p className="text-textTertiary">loading…</p>
        ) : me === null ? (
          <>
            <p className="text-sm text-textSecondary">log in to link this phone</p>
            <Button id="link-login" variant="primary" className="self-start px-3 py-1.5 text-sm max-md:min-h-11" onClick={() => openAuthDialog('login')}>
              log in
            </Button>
          </>
        ) : !linkOn ? (
          <p id="link-off" className="text-sm text-textSecondary">
            not available
          </p>
        ) : state === 'ready' && !linking ? (
          <p id="link-ready" className="text-sm font-semibold text-increase">
            this phone is already unlocked
          </p>
        ) : expired ? (
          <p id="link-expired" className="text-sm text-textSecondary">
            code expired
          </p>
        ) : ready || linking ? (
          <Suspense fallback={null}>
            <LinkReceiver entry={entry ?? null} onDone={() => navigate('/')} />
          </Suspense>
        ) : state === 'off' ? (
          <p className="text-sm text-textSecondary">set up private messages first</p>
        ) : (
          <p className="text-sm text-textSecondary">not available</p>
        )}
      </div>
    </PageFrame>
  );
}

async function parse(fragment: string | null) {
  if (!fragment) return null;
  const { parseFragment } = await linkModule();
  const got = parseFragment(fragment);
  return got ? { via: 1 as const, ...got } : null;
}
