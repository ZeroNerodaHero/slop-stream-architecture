import { RiCheckLine, RiCloseLine, RiExternalLinkLine, RiFileCopyLine } from '@remixicon/react';
import { type CSSProperties, type KeyboardEvent, type ReactNode, type SyntheticEvent, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import type { AboutBlock } from '@/infra/about-blocks';
import { api } from '@/infra/api';
import { copyText } from '@/infra/copy-text';
import { useIsMobile } from '@/infra/mobile';
import { offlinePictureUrl } from '@/infra/offline-edit';
import { About } from '@/shared-components/About';
import { BlurredPicture } from '@/shared-components/BlurredPicture';
import { Button } from '@/shared-components/Button';
import { Face } from '@/shared-components/Face';
import { LastLivePill, OfflinePill } from '@/shared-components/PlayerPills';
import { ProfileCard, type ProfilePeek, useProfileCard } from '@/shared-components/ProfilePopup';
import { Segmented } from '@/shared-components/Segmented';
import { Tooltip } from '@/shared-components/Tooltip';
import { useStackedWindow } from '@/shared-components/useStackedWindow';
import { cn } from '@/utils/cn';
import { TAB, TAB_OFF, TAB_ON } from '@/utils/tabs';

import { AboutDoc } from './AboutDoc';
import { useWidth } from './AboutGrid';
import { TOOL } from './BlockTools';
import type { PageMeta } from './BlockView';

export type PreviewView = 'stream' | 'phone' | 'profile';

const VIEWS: readonly { value: PreviewView; label: string }[] = [
  { value: 'stream', label: 'stream' },
  { value: 'phone', label: 'mobile' },
  { value: 'profile', label: 'profile' }
];
const DESK_TABS = ['about', 'calendar', 'socials'] as const;
const PHONE_TABS = [...DESK_TABS, 'chat'] as const;
const PHONE_TAB =
  '-mb-px min-h-11 whitespace-nowrap border-b-2 px-3 text-sm font-semibold leading-tight bubble:mb-0 bubble:min-h-10 bubble:rounded-control bubble:border-b-0';
const FOCUSABLE = 'button:not(:disabled), a[href], [tabindex="0"]';
const LIVE_IN_PREVIEW = '[data-kind="schedule"] [role=tablist]';
const DEAD = 'a, button, [role=button], [role=tab], [role=link], input, textarea, label, summary, [tabindex]';
const SITE = 'https://nodentity.xyz';
const STAGE = 880;

export function aboutMeUrl(name: string): string {
  return `${SITE}/about-me/${encodeURIComponent(name)}`;
}

function stopDead(e: SyntheticEvent) {
  const at = e.target;
  if (!(at instanceof Element)) return;
  if (at.closest(LIVE_IN_PREVIEW)) return;
  if (!at.closest(DEAD)) return;
  e.preventDefault();
  e.stopPropagation();
}

function ReadOnly({ children, className, style }: { children: ReactNode; className?: string; style?: CSSProperties }) {
  return (
    <div
      data-read-only=""
      onClickCapture={stopDead}
      onAuxClickCapture={stopDead}
      onDragStartCapture={(e) => e.preventDefault()}
      style={style}
      className={cn('[&_audio]:pointer-events-none [&_iframe]:pointer-events-none [&_video]:pointer-events-none', className)}
    >
      {children}
    </div>
  );
}

function Player({ name, peek, now, phone }: { name: string; peek: ProfilePeek; now: number; phone: boolean }) {
  const card = peek.card;
  const avatar = card?.avatar ?? null;
  const picture = offlinePictureUrl(api, name, card?.offline ?? null, card?.thumbs?.[0]);
  const note = card?.offline_note ?? '';
  const lastLive = card?.last_live ?? null;
  return (
    <div
      id={phone ? 'about-preview-phone-player' : 'about-preview-stream-player'}
      className={cn(
        'relative aspect-video w-full overflow-hidden bg-black',
        phone ? 'border-b border-primaryStroke' : 'rounded-panel border border-primaryStroke bubble:border-transparent'
      )}
    >
      {picture ? (
        <img src={picture} alt="" draggable={false} className="absolute inset-0 h-full w-full object-cover" />
      ) : (
        <BlurredPicture name={name} version={avatar} strong />
      )}
      <OfflinePill note={note || undefined} />
      {lastLive && <LastLivePill id={phone ? 'about-preview-phone-last-live' : 'about-preview-stream-last-live'} at={lastLive} now={now} className="right-2" />}
    </div>
  );
}

function StreamView({ name, peek, now }: { name: string; peek: ProfilePeek; now: number }) {
  return (
    <div id="about-preview-stream" className="mx-auto flex w-full max-w-[880px] flex-col">
      <Player name={name} peek={peek} now={now} phone={false} />
      <div className="mt-2 w-full pb-4 bubble:rounded-panel bubble:bg-backgroundSecondary bubble:px-3 bubble:pt-2">
        <div className="flex min-h-12 items-end gap-4 border-b border-primaryStroke bubble:items-center bubble:border-transparent">
          <span className="min-w-0 flex-1 truncate pb-2 text-sm font-semibold text-textPrimary bubble:pb-0">{name}</span>
          <div role="tablist" aria-label="about them" className="flex shrink-0 gap-1">
            {DESK_TABS.map((t) => (
              <span key={t} role="tab" aria-selected={t === 'about'} className={cn(TAB, t === 'about' ? TAB_ON : TAB_OFF)}>
                {t}
              </span>
            ))}
          </div>
        </div>
        <div className="pt-4">
          <About name={name} id="about-preview-stream-about" />
        </div>
      </div>
    </div>
  );
}

function PhoneView({ name, peek, now }: { name: string; peek: ProfilePeek; now: number }) {
  return (
    <div
      id="about-preview-phone"
      className="mx-auto flex h-full max-h-[780px] w-[390px] max-w-full flex-col overflow-hidden rounded-panel border border-primaryStroke bg-background max-md:max-h-none max-md:rounded-none max-md:border-0"
    >
      <div className="flex shrink-0 items-center gap-2 border-b border-primaryStroke px-3 py-2">
        <Face name={name} version={peek.card?.avatar ?? null} className="h-8 w-8 text-sm" />
        <span className="min-w-0 truncate text-sm font-semibold">{name}</span>
      </div>
      <div id="about-preview-phone-scroll" className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        <ReadOnly>
          <Player name={name} peek={peek} now={now} phone />
          <div className="flex border-b border-primaryStroke px-1 bubble:border-transparent">
            {PHONE_TABS.map((t) => (
              <span
                key={t}
                className={cn(
                  PHONE_TAB,
                  'flex items-center',
                  t === 'chat' && 'ml-auto',
                  t === 'about' ? 'border-primaryBlue text-textPrimary bubble:bg-backgroundTertiary' : 'border-transparent text-textSecondary'
                )}
              >
                {t}
              </span>
            ))}
          </div>
          <div className="px-4 pb-4 pt-4">
            <About name={name} id="about-preview-phone-about" />
          </div>
        </ReadOnly>
      </div>
    </div>
  );
}

function ProfileView({ name, peek, avatar }: { name: string; peek: ProfilePeek; avatar: number | null }) {
  return (
    <div
      id="about-preview-profile"
      className="mx-auto flex w-full max-w-[720px] flex-col overflow-hidden border border-primaryStroke bg-backgroundSecondary text-base text-textPrimary md:rounded-panel max-md:rounded-panel"
    >
      <ReadOnly className="flex flex-col pb-0 pt-0 max-md:pt-5">
        <ProfileCard target={{ name, verified: false, avatar }} peek={peek} openedOn="" close={() => undefined} />
      </ReadOnly>
    </div>
  );
}

function LinkPill({ name }: { name: string }) {
  const url = aboutMeUrl(name);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(t);
  }, [copied]);
  return (
    <div id="about-preview-link" className="flex h-8 min-w-0 items-center gap-1 rounded-control border border-primaryStroke bg-backgroundSecondary pl-2.5 pr-0.5">
      <span id="about-preview-link-text" className="min-w-0 truncate text-xs text-textSecondary">
        {url.replace(/^https:\/\//, '')}
      </span>
      <Tooltip content={copied ? 'copied' : 'copy link'}>
        <button
          id="about-preview-copy"
          type="button"
          aria-label="copy link"
          onClick={() => void copyText(url).then((ok) => setCopied(ok))}
          className="flex size-7 shrink-0 items-center justify-center rounded-control text-textSecondary transition-colors duration-150 hover:bg-backgroundTertiary hover:text-primaryBlue focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-primaryBlue"
        >
          {copied ? <RiCheckLine size={14} aria-hidden /> : <RiFileCopyLine size={14} aria-hidden />}
        </button>
      </Tooltip>
      <Tooltip content="open">
        <a
          id="about-preview-open"
          href={url}
          target="_blank"
          rel="noopener noreferrer"
          aria-label="open"
          className="flex size-7 shrink-0 items-center justify-center rounded-control text-textSecondary transition-colors duration-150 hover:bg-backgroundTertiary hover:text-primaryBlue focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-primaryBlue"
        >
          <RiExternalLinkLine size={14} aria-hidden />
        </a>
      </Tooltip>
    </div>
  );
}

export function AboutPreview({
  name,
  blocks,
  cols,
  pcols,
  meta,
  changed,
  busy,
  publishWord,
  onPublish,
  onClose
}: {
  name: string;
  blocks: readonly AboutBlock[];
  cols: number;
  pcols: number;
  meta: PageMeta;
  changed: boolean;
  busy: boolean;
  publishWord: string;
  onPublish: () => void;
  onClose: () => void;
}) {
  const root = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLElement>(null);
  const [view, setView] = useState<PreviewView>('stream');
  const small = useIsMobile();
  const peek = useProfileCard(name);
  const [now] = useState(() => Date.now());
  const desk = useMemo(() => ({ blocks, cols, pcols, meta, phone: false }), [blocks, cols, pcols, meta]);
  const loose = useMemo(() => ({ blocks, cols, pcols, meta }), [blocks, cols, pcols, meta]);
  const [stage, setStage] = useState<HTMLDivElement | null>(null);
  const room = useWidth(stage);
  const fit = room > 0 && room < STAGE ? room / STAGE : 1;
  useStackedWindow(root, 'about-preview');

  useLayoutEffect(() => {
    const back = document.activeElement as HTMLElement | null;
    root.current?.querySelector<HTMLElement>('#about-preview-close')?.focus({ preventScroll: true });
    return () => back?.focus?.({ preventScroll: true });
  }, []);

  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      if (e.defaultPrevented) return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
      return;
    }
    if (e.key !== 'Tab') return;
    const all = [...(box.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])].filter((el) => el.getClientRects().length > 0);
    const first = all[0];
    const last = all[all.length - 1];
    if (!first || !last) return;
    const at = document.activeElement;
    if (e.shiftKey && (at === first || !box.current?.contains(at))) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && (at === last || !box.current?.contains(at))) {
      e.preventDefault();
      first.focus();
    }
  };

  const nothing = !changed;
  const blocked = nothing || busy;
  const publish = (
    <Button
      id="about-preview-publish"
      size="sm"
      variant="primary"
      aria-disabled={blocked}
      aria-busy={busy && changed}
      onClick={() => {
        if (!blocked) onPublish();
      }}
      className={cn(
        'h-8 min-w-[5.5rem] shrink-0 px-3 py-0 text-xs max-md:min-h-0',
        blocked && 'cursor-not-allowed opacity-50 hover:border-primaryBlue hover:bg-primaryBlue'
      )}
    >
      {nothing ? 'publish' : publishWord}
    </Button>
  );

  return createPortal(
    <div ref={root} id="about-preview-modal" onKeyDown={onKey} className={cn('fixed inset-0 flex justify-center', small ? 'items-stretch' : 'items-center p-4')}>
      <div id="about-preview-backdrop" aria-hidden onClick={onClose} className="absolute inset-0 bg-black/60" />
      <section
        ref={box}
        role="dialog"
        aria-modal="true"
        aria-labelledby="about-preview-title"
        className={cn(
          'relative flex flex-col overflow-hidden border border-primaryStroke bg-background text-textPrimary',
          small ? 'h-dvh w-full border-0 pt-[env(safe-area-inset-top)]' : 'h-[min(900px,calc(100dvh-2rem))] w-[min(1180px,calc(100vw-2rem))] rounded-panel'
        )}
      >
        <header className="flex shrink-0 items-center gap-2 border-b border-primaryStroke px-3 py-2">
          <h2 id="about-preview-title" className="min-w-0 flex-1 truncate border-l-4 border-primaryBlue pl-3 text-sm font-semibold">
            preview
          </h2>
          <Segmented id="about-preview-view" label="preview as" options={VIEWS} value={view} onChange={setView} className={cn('shrink-0', small && 'h-9')} />
          <div className="flex min-w-0 flex-1 justify-end">
            <Tooltip content="close">
              <button id="about-preview-close" type="button" aria-label="close" aria-keyshortcuts="Escape" onClick={onClose} className={cn(TOOL, small && 'size-10')}>
                <RiCloseLine size={16} aria-hidden />
              </button>
            </Tooltip>
          </div>
        </header>
        <AboutDoc.Provider value={view === 'profile' ? loose : desk}>
          <div
            id="about-preview-body"
            data-view={view}
            className={cn(
              'min-h-0 flex-1 bg-backgroundSecondary',
              view === 'phone' ? (small ? 'overflow-hidden' : 'overflow-hidden p-4') : 'overflow-y-auto overscroll-contain p-4 max-md:p-2',
              view === 'stream' && 'bg-background'
            )}
          >
            {view === 'stream' ? (
              <div ref={setStage} className="w-full">
                <ReadOnly style={fit < 1 ? { width: STAGE, zoom: fit } : undefined}>
                  <StreamView name={name} peek={peek} now={now} />
                </ReadOnly>
              </div>
            ) : view === 'phone' ? (
              <PhoneView name={name} peek={peek} now={now} />
            ) : (
              <ProfileView name={name} peek={peek} avatar={meta.avatar} />
            )}
          </div>
        </AboutDoc.Provider>
        <footer
          id="about-preview-footer"
          className="flex shrink-0 items-center gap-2 border-t border-primaryStroke px-3 py-2 max-md:pb-[max(0.5rem,env(safe-area-inset-bottom))]"
        >
          <LinkPill name={name} />
          <div className="ml-auto flex shrink-0 items-center">{nothing ? <Tooltip content="nothing to publish">{publish}</Tooltip> : publish}</div>
        </footer>
      </section>
    </div>,
    document.body
  );
}
