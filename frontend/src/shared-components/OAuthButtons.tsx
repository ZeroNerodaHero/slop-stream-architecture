import { RiDiscordFill, RiGoogleFill, RiKickFill, RiLoginBoxLine, RiTwitchFill } from '@remixicon/react';
import { useAtomValue } from 'jotai';
import { type CSSProperties, useEffect } from 'react';

import type { OAuthProvider } from '@/infra/api';
import { loadOAuthProviders, oauthProvidersAtom, oauthStartUrl } from '@/infra/atoms/auth-atoms';
import { cancelDesktopLogin, desktopLoginAtom, startDesktopLogin } from '@/infra/desktop/login';
import { rememberReturn } from '@/infra/oauth';
import { store } from '@/infra/store';
import { inTauri } from '@/infra/update-check';
import { Button } from '@/shared-components/Button';
import { NoticeDialog } from '@/shared-components/NoticeDialog';
import { cn } from '@/utils/cn';

export const PROVIDER_COLOR: Partial<Record<OAuthProvider, { brand: string; hover: string; text: string; on?: string }>> = {
  google: { brand: '#EA4335', hover: '#D33426', text: '#EA4335' },
  discord: { brand: '#5865F2', hover: '#4752C4', text: '#8891F2' },
  twitch: { brand: '#9146FF', hover: '#772CE8', text: '#A970FF' },
  kick: { brand: '#53FC18', hover: '#3FD10C', text: '#53FC18', on: '#0B0E0F' }
};

export function providerBrandStyle(provider: OAuthProvider): CSSProperties {
  const color = PROVIDER_COLOR[provider];
  return {
    '--brand': color?.brand ?? 'rgb(var(--primary-color))',
    '--brand-hover': color?.hover ?? 'rgb(var(--primary-color-hover))',
    '--brand-on': color?.on ?? '#fff'
  } as CSSProperties;
}

export function ProviderIcon({ provider, size = 18 }: { provider: OAuthProvider; size?: number }) {
  switch (provider) {
    case 'google':
      return <RiGoogleFill aria-hidden size={size} />;
    case 'discord':
      return <RiDiscordFill aria-hidden size={size} />;
    case 'twitch':
      return <RiTwitchFill aria-hidden size={size} />;
    case 'kick':
      return <RiKickFill aria-hidden size={size} />;
    default:
      return <RiLoginBoxLine aria-hidden size={size} />;
  }
}

const DESKTOP = inTauri();

const ROW =
  'flex h-10 w-full min-w-0 flex-row items-center justify-center gap-2 whitespace-nowrap rounded-control border border-[var(--brand)] bg-[var(--brand)] px-2 text-sm font-semibold leading-none text-[var(--brand-on)] transition-[background-color,border-color,transform] duration-100 hover:border-[var(--brand-hover)] hover:bg-[var(--brand-hover)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--brand)] active:scale-[0.97] motion-reduce:active:scale-100 max-md:h-11';

function RowFace({ provider }: { provider: OAuthProvider }) {
  return (
    <>
      <ProviderIcon provider={provider} size={16} />
      <span>{provider}</span>
    </>
  );
}

function Or() {
  return (
    <>
      <span aria-hidden className="h-px flex-1 bg-primaryStroke" />
      or
      <span aria-hidden className="h-px flex-1 bg-primaryStroke" />
    </>
  );
}

function DesktopSlot() {
  const { waiting, error } = useAtomValue(desktopLoginAtom);
  return (
    <div id="oauth-or" className="flex h-8 items-center gap-3 text-sm text-textTertiary max-md:h-11" aria-live="polite">
      {waiting !== null ? (
        <>
          <p id="oauth-desktop-wait" className="min-w-0 flex-1 text-textSecondary">
            finish in your browser
          </p>
          <Button id="oauth-desktop-cancel" size="sm" onClick={cancelDesktopLogin}>
            cancel
          </Button>
        </>
      ) : (
        <Or />
      )}
      {error && (
        <NoticeDialog id="oauth-desktop-error" title="not logged in" message={error} onClose={() => store.set(desktopLoginAtom, { waiting: null, error: '' })} />
      )}
    </div>
  );
}

export function OAuthButtons() {
  const providers = useAtomValue(oauthProvidersAtom);

  useEffect(() => {
    void loadOAuthProviders();
  }, []);

  if (!providers?.length) return null;
  return (
    <div className="flex flex-col gap-3" aria-label="log in with another account">
      <div className={cn('grid gap-2', providers.length > 1 ? 'grid-cols-2' : 'grid-cols-1')}>
        {providers.map((p) =>
          DESKTOP ? (
            <button key={p} id={`oauth-${p}`} type="button" onClick={() => void startDesktopLogin(p)} style={providerBrandStyle(p)} className={ROW}>
              <RowFace provider={p} />
            </button>
          ) : (
            <a key={p} id={`oauth-${p}`} href={oauthStartUrl(p)} onClick={() => rememberReturn(false)} style={providerBrandStyle(p)} className={ROW}>
              <RowFace provider={p} />
            </a>
          )
        )}
      </div>
      {DESKTOP ? (
        <DesktopSlot />
      ) : (
        <div id="oauth-or" className="flex items-center gap-3 text-sm text-textTertiary">
          <Or />
        </div>
      )}
    </div>
  );
}
