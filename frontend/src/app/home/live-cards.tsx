import { RiEyeLine } from '@remixicon/react';
import { atom, useAtomValue } from 'jotai';
import { selectAtom } from 'jotai/utils';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';

import { byViewers, uptime } from '@/app/home/arrange';
import { CARD_LINK } from '@/app/home/cards';
import { hoverPreview, type HoverPreview } from '@/app/home/hover';
import { stillPictures } from '@/app/home/stills';
import { api, type LiveStream } from '@/infra/api';
import { homeNowAtom, homeStreamsAtom, homeViewersAtom, viewersOfAtom } from '@/infra/atoms/home-atoms';
import { previewStreamsAtom, setHomePreviews } from '@/infra/preview';
import { store } from '@/infra/store';
import { Avatar } from '@/shared-components/Avatar';
import { Badge } from '@/shared-components/Badge';
import { BlurredPicture } from '@/shared-components/BlurredPicture';
import { buttonClassName } from '@/shared-components/Button';
import { FollowButton } from '@/shared-components/FollowButton';
import { Tooltip } from '@/shared-components/Tooltip';
import { ViewerCount } from '@/shared-components/ViewerCount';
import { cn } from '@/utils/cn';
import { compactCount } from '@/utils/count';
import { since } from '@/utils/since';

export const homeHoverAtom = atom<string | null>(null);

export function useHovered(name: string): boolean {
  const selector = useMemo(() => selectAtom(homeHoverAtom, (hover) => hover === name), [name]);
  return useAtomValue(selector);
}

export function setHomeHover(next: string | null | ((current: string | null) => string | null)): void {
  const current = store.get(homeHoverAtom);
  store.set(homeHoverAtom, typeof next === 'function' ? next(current) : next);
}

export function HoverPreviews({ names, playing }: { names: string; playing: string }) {
  const hover = useAtomValue(homeHoverAtom);
  useEffect(() => {
    const live = names ? names.split(',') : [];
    const shown = playing ? playing.split(',').filter((name) => live.includes(name)) : [];
    if (hover && (!live.includes(hover) || shown.includes(hover))) store.set(homeHoverAtom, null);
    else if (hover) shown.push(hover);
    setHomePreviews(shown);
  }, [names, playing, hover]);
  return null;
}

export function useCardHover(): HoverPreview {
  const [cardHover] = useState(() => hoverPreview(window, setHomeHover));
  useEffect(
    () => () => {
      cardHover.dispose();
      setHomePreviews([]);
    },
    [cardHover]
  );
  return cardHover;
}

export function hoverOf(cardHover: HoverPreview, name: string): { onEnter: (pointer: string) => void; onLeave: () => void } {
  return {
    onEnter: (pointer) => cardHover.enter(name, pointer, store.get(homeHoverAtom)),
    onLeave: () => cardHover.leave(name)
  };
}

export const watchPath = (name: string) => `/watch/${encodeURIComponent(name)}`;

const stills = stillPictures({ custom: api.streamThumbUrl, camera: api.thumbUrl });

export const PILL =
  'relative flex items-center gap-1.5 rounded-control border border-white/10 bg-black/70 px-2 py-0.5 text-sm font-semibold text-white backdrop-blur-sm';

export function LiveSince({ since: at }: { since: string | null }) {
  const now = useAtomValue(homeNowAtom);
  return <>{since(at, now) || 'live'}</>;
}

export function Uptime({ since: at }: { since: string | null }) {
  const now = useAtomValue(homeNowAtom);
  return <>{uptime(at, now) || 'live'}</>;
}

function CardViewers({ name, idPrefix }: { name: string; idPrefix: string }) {
  const count = useAtomValue(viewersOfAtom(name));
  if (count === null) return null;
  return (
    <span className="absolute bottom-3 right-3 z-10 rounded-control border border-white/10 bg-black/70 px-2 py-0.5 text-sm font-semibold text-white backdrop-blur-sm">
      <ViewerCount id={`${idPrefix}viewers-${name}`} count={count} />
    </span>
  );
}

export function ViewersPill({ name, id, short = false, className }: { name: string; id: string; short?: boolean; className?: string }) {
  const count = useAtomValue(viewersOfAtom(name));
  if (count === null) return null;
  return (
    <span id={id} data-viewers={count} className={cn(PILL, 'tabular-nums', className)}>
      <RiEyeLine aria-hidden size={14} className="shrink-0" />
      {compactCount(count)}
      {short ? <span className="sr-only"> watching</span> : ' watching'}
    </span>
  );
}

export function LiveBadge({ className, children }: { className?: string; children?: ReactNode }) {
  return (
    <span
      className={cn(
        'pointer-events-none z-10 flex items-center gap-1.5 rounded-control bg-decrease px-2 py-0.5 text-xs font-bold uppercase tracking-wide text-white',
        className
      )}
    >
      <span aria-hidden className="h-1.5 w-1.5 animate-pulse bg-white motion-reduce:animate-none bubble:rounded-avatar" />
      {children ?? 'live'}
    </span>
  );
}

function Thumb({ name, eager }: { name: string; eager: boolean }) {
  const [src, setSrc] = useState(() => stills.src(name, []));
  const [missing, setMissing] = useState(false);
  const wait = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (wait.current !== null) clearTimeout(wait.current);
    },
    []
  );

  return (
    <img
      src={src}
      alt=""
      draggable={false}
      data-thumb={name}
      loading={eager ? 'eager' : 'lazy'}
      fetchPriority={eager ? 'high' : 'auto'}
      decoding={eager ? 'auto' : 'async'}
      className={cn('absolute inset-0 h-full w-full object-cover', missing && 'opacity-0')}
      onError={() => {
        if (wait.current !== null) return;
        setMissing(true);
        const next = stills.missed(name, src);
        if (!next) return;
        wait.current = window.setTimeout(() => {
          wait.current = null;
          setSrc(next);
        }, 2000);
      }}
      onLoad={() => {
        stills.loaded(name);
        setMissing(false);
      }}
    />
  );
}

function PreviewVideo({ name }: { name: string }) {
  const stream = useAtomValue(previewStreamsAtom)[name] ?? null;
  const ref = useRef<HTMLVideoElement | null>(null);
  const [playing, setPlaying] = useState(false);

  useEffect(() => {
    setPlaying(false);
    const el = ref.current;
    if (!el || el.srcObject === stream) return;
    el.srcObject = stream;
    if (stream) void el.play().catch(() => undefined);
  }, [stream]);

  return (
    <video
      ref={ref}
      data-preview={name}
      autoPlay
      playsInline
      muted
      aria-hidden
      onPlaying={() => setPlaying(true)}
      className={cn('absolute inset-0 h-full w-full object-cover', !playing && 'opacity-0')}
    />
  );
}

export function StreamPicture({ stream, eager = false, playing }: { stream: LiveStream; eager?: boolean; playing: boolean }) {
  const thumbs = stream.thumbs ?? [];
  return (
    <>
      {thumbs.length > 0 ? (
        <BlurredPicture
          name={stream.name}
          version={stream.avatar}
          src={stills.src(stream.name, thumbs)}
          loading={eager ? 'eager' : 'lazy'}
          fetchPriority={eager ? 'high' : 'auto'}
        />
      ) : (
        <>
          {stream.avatar !== null && <BlurredPicture name={stream.name} version={stream.avatar} />}
          <Thumb name={stream.name} eager={eager} />
        </>
      )}
      {playing && <PreviewVideo name={stream.name} />}
    </>
  );
}

export function Face({ stream, className }: { stream: LiveStream; className?: string }) {
  if (stream.avatar !== null) return <Avatar name={stream.name} version={stream.avatar} className={cn('mr-0 h-9 w-9 shrink-0', className)} />;
  return (
    <span
      aria-hidden
      className={cn(
        'flex h-9 w-9 shrink-0 items-center justify-center rounded-avatar border border-primaryStroke bg-backgroundTertiary text-base font-semibold uppercase text-textSecondary',
        className
      )}
    >
      {stream.name[0]}
    </span>
  );
}

function Marks({ stream }: { stream: LiveStream }) {
  return (
    <>
      {stream.verified && (
        <Tooltip content="verified">
          <span role="img" aria-label="has an account" className="pointer-events-auto ml-1.5 shrink-0 text-increase">
            ✓
          </span>
        </Tooltip>
      )}
      {stream.badge && <Badge group={stream.badge} className="ml-1.5 shrink-0" />}
    </>
  );
}

export function Card({
  stream,
  featured,
  forcePlaying = false,
  onEnter,
  onLeave,
  idPrefix = '',
  eager = false,
  corner
}: {
  stream: LiveStream;
  featured: boolean;
  eager?: boolean;
  forcePlaying?: boolean;
  onEnter: (pointer: string) => void;
  onLeave: () => void;
  idPrefix?: string;
  corner?: ReactNode;
}) {
  const hovered = useHovered(stream.name);
  const playing = forcePlaying || hovered;
  return (
    <article className={CARD_LINK} data-featured={featured ? stream.name : undefined} onPointerEnter={(event) => onEnter(event.pointerType)} onPointerLeave={onLeave}>
      <Link
        to={watchPath(stream.name)}
        state={{ live: true }}
        aria-label={`watch ${stream.name}`}
        className="block outline-none"
        onFocus={() => onEnter('keyboard')}
        onBlur={onLeave}
      >
        <div className="relative aspect-video overflow-hidden border-b border-primaryStroke bg-black bubble:m-1.5 bubble:mb-0 bubble:rounded-card bubble:border-b-0">
          <div className="absolute inset-0 transition-transform duration-300 ease-out group-hover:scale-105">
            <StreamPicture stream={stream} eager={eager} playing={playing} />
          </div>
          <span className="absolute right-3 top-3 z-10 flex items-center gap-1.5 rounded-control border border-white/10 bg-black/70 px-2 py-0.5 text-sm font-semibold uppercase tracking-wide text-white backdrop-blur-sm">
            <span aria-hidden className="h-2 w-2 animate-pulse bg-increase bubble:rounded-avatar" />
            <LiveSince since={stream.since} />
          </span>
          {corner}
          <CardViewers name={stream.name} idPrefix={idPrefix} />
        </div>
        <div className="flex items-start gap-2.5 px-3 py-2.5">
          <Face stream={stream} />
          <div className="min-w-0 flex-1">
            <h2 className="flex min-w-0 items-center text-base font-semibold leading-5">
              <span className="truncate">{stream.name}</span>
              <Marks stream={stream} />
            </h2>
            {stream.bio && <p className="mt-0.5 line-clamp-2 text-sm leading-snug text-textSecondary [overflow-wrap:anywhere]">{stream.bio}</p>}
          </div>
        </div>
      </Link>
    </article>
  );
}

export function HeroCaption({ stream, idPrefix, follow = false, compact = false }: { stream: LiveStream; idPrefix: string; follow?: boolean; compact?: boolean }) {
  return (
    <div
      className={cn(
        'pointer-events-none absolute inset-x-0 bottom-0 z-10 flex flex-wrap items-end gap-x-4 gap-y-3 bg-gradient-to-t from-black/90 via-black/50 to-transparent px-6 pb-5 pt-24 text-white',
        'max-md:gap-x-3 max-md:px-3.5 max-md:pb-3.5 max-md:pt-16',
        compact && 'max-md:flex-nowrap max-md:items-center'
      )}
    >
      <Face stream={stream} className="h-14 w-14 border-white/20 text-2xl max-md:h-11 max-md:w-11 max-md:text-xl" />
      <div className={cn('min-w-0 flex-1', !compact && 'max-md:basis-full')}>
        <h3 className="flex min-w-0 items-center text-3xl font-bold leading-tight tracking-tight max-md:text-2xl">
          <span className="truncate">{stream.name}</span>
          <Marks stream={stream} />
        </h3>
        {stream.bio && (
          <p className={cn('mt-1 line-clamp-2 text-[15px] leading-snug text-white/80 [overflow-wrap:anywhere] max-md:text-sm', compact && 'max-md:line-clamp-1')}>
            {stream.bio}
          </p>
        )}
        {stream.since && !compact && (
          <div className="mt-3 flex flex-wrap gap-2 max-md:mt-2">
            <span id={`${idPrefix}uptime-${stream.name}`} className={cn(PILL, 'tabular-nums')}>
              up <Uptime since={stream.since} />
            </span>
          </div>
        )}
      </div>
      <div className="pointer-events-auto flex shrink-0 items-center gap-2">
        {follow && <FollowButton id={`${idPrefix}follow-${stream.name}`} name={stream.name} className="h-10 py-0" />}
        <Link id={`${idPrefix}watch-${stream.name}`} to={watchPath(stream.name)} state={{ live: true }} className={buttonClassName('primary', 'h-10 px-5 py-0 text-sm')}>
          watch
        </Link>
      </div>
    </div>
  );
}

export function Hero({ stream }: { stream: LiveStream }) {
  return (
    <article id="hero" data-featured={stream.name} className={cn(CARD_LINK, 'relative aspect-[2/1] bg-black max-md:aspect-square')}>
      <Link to={watchPath(stream.name)} state={{ live: true }} aria-label={`watch ${stream.name}`} className="absolute inset-0 block outline-none">
        <span className="absolute inset-0 transition-transform duration-300 ease-out group-hover:scale-[1.02] motion-reduce:transition-none motion-reduce:group-hover:scale-100">
          <StreamPicture stream={stream} eager playing />
        </span>
        <span aria-hidden className="absolute inset-0 bg-gradient-to-r from-black/45 via-transparent to-transparent" />
      </Link>
      <LiveBadge className="absolute left-4 top-4" />
      <ViewersPill name={stream.name} id={`viewers-${stream.name}`} className="pointer-events-none absolute right-4 top-4 z-10" />
      <HeroCaption stream={stream} idPrefix="hero-" follow />
    </article>
  );
}

export function MiniCard({
  stream,
  idPrefix = '',
  fresh = false,
  onEnter,
  onLeave
}: {
  stream: LiveStream;
  idPrefix?: string;
  fresh?: boolean;
  onEnter: (pointer: string) => void;
  onLeave: () => void;
}) {
  const hovered = useHovered(stream.name);
  return (
    <article id={`${idPrefix}card-${stream.name}`} className={cn(CARD_LINK, 'relative')} onPointerEnter={(event) => onEnter(event.pointerType)} onPointerLeave={onLeave}>
      <Link
        to={watchPath(stream.name)}
        state={{ live: true }}
        aria-label={`watch ${stream.name}`}
        className={cn(
          'grid items-center gap-2.5 p-1.5 outline-none',
          fresh ? 'grid-cols-[112px_minmax(0,1fr)]' : 'grid-cols-[148px_minmax(0,1fr)] max-xl:grid-cols-[120px_minmax(0,1fr)]'
        )}
        onFocus={() => onEnter('keyboard')}
        onBlur={onLeave}
      >
        <span className="relative aspect-video overflow-hidden rounded-card bg-black">
          <StreamPicture stream={stream} playing={hovered} />
          {!fresh && <ViewersPill name={stream.name} id={`${idPrefix}viewers-${stream.name}`} short className="absolute bottom-1.5 right-1.5 px-1.5 text-xs" />}
        </span>
        <span className="min-w-0 pr-1">
          <span className="block truncate text-sm font-semibold">{stream.name}</span>
          {stream.bio && <span className="block truncate text-xs text-textSecondary">{stream.bio}</span>}
          <span className="mt-1 flex items-center gap-2 text-xs text-textTertiary">
            {fresh ? (
              <>
                <span id={`${idPrefix}uptime-${stream.name}`} className="font-semibold text-increase">
                  live <Uptime since={stream.since} />
                </span>
                <FreshViewers name={stream.name} />
              </>
            ) : (
              <Uptime since={stream.since} />
            )}
          </span>
        </span>
      </Link>
    </article>
  );
}

function FreshViewers({ name }: { name: string }) {
  const count = useAtomValue(viewersOfAtom(name));
  if (count === null) return null;
  return <span className="tabular-nums">{compactCount(count)} watching</span>;
}

const rankedNamesAtom = atom((get) => {
  const list = get(homeStreamsAtom);
  if (!list) return '';
  const viewers = get(homeViewersAtom);
  return byViewers(list, (name) => viewers.get(name) ?? null)
    .map((stream) => stream.name)
    .join('\n');
});

export function useRanked(list: LiveStream[] | undefined): LiveStream[] | undefined {
  const order = useAtomValue(rankedNamesAtom);
  return useMemo(() => {
    if (!list) return undefined;
    const byName = new Map(list.map((stream) => [stream.name, stream]));
    const ranked = order ? order.split('\n').flatMap((name) => byName.get(name) ?? []) : [];
    return ranked.length === list.length ? ranked : list;
  }, [list, order]);
}
