import { RiArrowRightSLine, RiTimeLine, RiUserLine } from '@remixicon/react';
import { useQuery } from '@tanstack/react-query';
import { useAtomValue } from 'jotai';
import { lazy, Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';

import { freshCount, justStarted, mosaic, splitHero, type Tile, type TileSize, UP_NEXT } from '@/app/home/arrange';
import { CARD, CARD_LINK } from '@/app/home/cards';
import {
  Card,
  Face,
  Hero,
  HeroCaption,
  hoverOf,
  HoverPreviews,
  LiveBadge,
  MiniCard,
  PILL,
  StreamPicture,
  Uptime,
  useCardHover,
  useHovered,
  useRanked,
  ViewersPill,
  watchPath
} from '@/app/home/live-cards';
import { api, messageOf, type LiveStream, type Recent, type Server } from '@/infra/api';
import { meAtom } from '@/infra/atoms/auth-atoms';
import { followingAtom, followingNamesAtom } from '@/infra/atoms/follow-atoms';
import { enterHome, homeErrorAtom, homeGroups, homeNowAtom, homeStreamsAtom, homeViewersAtom, leaveHome } from '@/infra/atoms/home-atoms';
import { useIsMobile } from '@/infra/mobile';
import { Face as PersonFace } from '@/shared-components/Face';
import { GroupSquare } from '@/shared-components/GroupSquare';
import { buttonClassName } from '@/shared-components/Button';
import { Carousel } from '@/shared-components/Carousel';
import { FollowButton } from '@/shared-components/FollowButton';
import { PageFrame } from '@/shared-components/PageFrame';
import { usePeek } from '@/shared-components/peek';
import { Who } from '@/shared-components/PersonRow';
import { ProfileLink, useShowProfile } from '@/shared-components/ProfileLink';
import { PresenceSquare } from '@/shared-components/PresenceSquare';
import { LIVE_LINE, OFFLINE_LINE, SECTION_COUNT, SECTION_TITLE } from '@/shared-components/section';
import { Bone, Skeleton } from '@/shared-components/Skeleton';
import { Tooltip } from '@/shared-components/Tooltip';
import { cn } from '@/utils/cn';
import { compactCount } from '@/utils/count';
import { ago } from '@/utils/since';

const PEOPLE_POLL_MS = 10_000;
const PEEK_MS = 200;

const GRID = 'grid grid-cols-[repeat(auto-fill,minmax(280px,1fr))] gap-4';
const RECENT_GRID = 'grid grid-cols-[repeat(auto-fill,minmax(280px,1fr))] gap-3';
const HERO_ROW = 'grid items-start gap-3 md:grid-cols-[minmax(0,1fr)_280px] xl:grid-cols-[minmax(0,1fr)_340px]';
const LIVE_ROW = '[&>li]:w-[262px] max-md:[&>li]:w-[230px]';
const GROUP_ROW = '[&>li]:w-[168px] max-md:[&>li]:w-[132px]';
const MOSAIC = 'grid grid-flow-row-dense auto-rows-[56px] grid-cols-12 gap-1.5 xl:auto-rows-[70px] max-md:auto-rows-[52px] max-md:grid-cols-6';
const TILE: Record<TileSize, string> = {
  solo: 'col-span-12 row-span-7 max-md:col-span-6 max-md:row-span-5',
  lead: 'col-span-7 row-span-6 max-md:col-span-6 max-md:row-span-5',
  tall: 'col-span-5 row-span-6 max-md:col-span-6 max-md:row-span-3',
  large: 'col-span-5 row-span-3 max-md:col-span-6 max-md:row-span-3',
  medium: 'col-span-4 row-span-3 max-md:col-span-3 max-md:row-span-2',
  small: 'col-span-3 row-span-2 max-md:col-span-3 max-md:row-span-2'
};
const GROUPS_GUESS = 6;
const RECENT_GUESS = 6;
const MOSAIC_GUESS = 6;

const RECENT_COUNT_KEY = 'home:recent-count';
function recentSkeletonCount(): number {
  try {
    const raw = localStorage.getItem(RECENT_COUNT_KEY);
    if (raw !== null) {
      const n = parseInt(raw, 10);
      if (Number.isFinite(n) && n >= 0) return Math.min(n, 48);
    }
  } catch {
    return RECENT_GUESS;
  }
  return RECENT_GUESS;
}

const PersonCard = lazy(() => import('@/shared-components/PersonCard').then((m) => ({ default: m.PersonCard })));

function TimeAgo({ at }: { at: string }) {
  const now = useAtomValue(homeNowAtom);
  return <>{ago(at, now)}</>;
}

const TITLE_LINK =
  'group/title outline-none transition-[background-color,border-color,transform] duration-150 hover:border-textPrimary focus-visible:border-textPrimary active:scale-[0.97] motion-reduce:transition-none motion-reduce:active:scale-100 bubble:hover:bg-secondaryStroke bubble:focus-visible:bg-secondaryStroke';
const TITLE_ARROW =
  'shrink-0 self-center text-textTertiary transition-[color,transform] duration-150 group-hover/title:translate-x-0.5 group-hover/title:text-textPrimary group-focus-visible/title:translate-x-0.5 group-focus-visible/title:text-textPrimary motion-reduce:transition-none motion-reduce:group-hover/title:translate-x-0 motion-reduce:group-focus-visible/title:translate-x-0';

function Part({
  id,
  title,
  line,
  heading,
  to,
  label,
  linkId,
  children
}: {
  id: string;
  title: string;
  line: string;
  heading: ReactNode;
  to?: string;
  label?: string;
  linkId?: string;
  children: ReactNode;
}) {
  return (
    <section id={id} aria-labelledby={`${id}-title`} data-title={title}>
      <h2 className="sticky top-[var(--banner-h,0px)] z-30 flex h-16 w-fit items-center max-md:static">
        {to && label ? (
          <Tooltip content={label}>
            <Link id={linkId} to={to} className={cn(SECTION_TITLE, line, TITLE_LINK)}>
              <span id={`${id}-title`} className="flex items-baseline gap-2">
                {heading}
              </span>
              <RiArrowRightSLine aria-hidden size={16} className={TITLE_ARROW} />
            </Link>
          </Tooltip>
        ) : (
          <span id={`${id}-title`} className={cn(SECTION_TITLE, line)}>
            {heading}
          </span>
        )}
      </h2>
      <div className="pb-6">{children}</div>
    </section>
  );
}

function Followed({ streams, playing, cardHover }: { streams: LiveStream[]; playing: string; cardHover: ReturnType<typeof useCardHover> }) {
  const me = useAtomValue(meAtom);
  const following = useAtomValue(followingAtom);
  const names = useAtomValue(followingNamesAtom);
  if (!me || !following || following.length === 0) return null;
  const list = streams.filter((stream) => names.has(stream.name));
  return (
    <Part
      id="followed"
      title="following"
      line={LIVE_LINE}
      heading={
        <>
          following
          <span id="followed-count" className={SECTION_COUNT}>
            {list.length}
          </span>
        </>
      }
    >
      {list.length === 0 && <p className="text-textSecondary">nobody you follow is live right now.</p>}
      {list.length > 0 && (
        <div id="followed-list" className={GRID}>
          {list.map((stream) => (
            <Card key={stream.name} stream={stream} featured={false} forcePlaying={stream.name === playing} {...hoverOf(cardHover, stream.name)} idPrefix="followed-" />
          ))}
        </div>
      )}
    </Part>
  );
}

function RecentCard({ person: p }: { person: Recent }) {
  const peek = usePeek(PEEK_MS);
  const { show } = useShowProfile();
  const target = { name: p.name, verified: p.verified, oauth_verified: p.oauth_verified, avatar: p.avatar };
  const open = () => {
    peek.close();
    show(target);
  };
  return (
    <article
      id={`recent-${p.name}`}
      data-presence={p.presence}
      className={cn(CARD_LINK, 'relative flex cursor-pointer items-center gap-2 p-2.5')}
      onPointerEnter={(e) => peek.show(e, e.currentTarget)}
      onPointerLeave={(e) => peek.leave(e.currentTarget)}
      onPointerDown={(e) => {
        if (e.target instanceof Element && e.target.closest('button, a') && !e.target.closest('[data-peek-hold]')) peek.close();
      }}
      onFocus={(e) => {
        if (!e.target.closest('button')) peek.focus(e, e.currentTarget);
      }}
      onBlur={peek.blur}
      onKeyDown={peek.keyDown}
    >
      <div className="relative flex shrink-0">
        <PersonFace name={p.name} version={p.avatar} className="h-10 w-10 text-base" />
        <PresenceSquare status={p.presence} className="border-backgroundSecondary" />
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <ProfileLink
          id={`recent-link-${p.name}`}
          person={target}
          className="flex min-w-0 rounded-card border border-transparent outline-none after:absolute after:inset-0 focus-visible:border-primaryBlue"
        >
          <Who name={p.name} verified={p.verified} oauthVerified={p.oauth_verified} className="text-base" />
        </ProfileLink>
        <div className="flex items-center gap-1.5 text-xs text-textTertiary">
          <RiTimeLine aria-hidden size={12} className="shrink-0" />
          <Tooltip content={new Date(p.ended_at).toLocaleString()}>
            <span id={`recent-when-${p.name}`} className="relative z-10 whitespace-nowrap" onClick={open}>
              <TimeAgo at={p.ended_at} />
            </span>
          </Tooltip>
          <span aria-hidden>·</span>
          <Tooltip content={`${p.followers} ${p.followers === 1 ? 'follower' : 'followers'}`}>
            <span
              id={`recent-followers-${p.name}`}
              role="img"
              aria-label={`${p.followers} ${p.followers === 1 ? 'follower' : 'followers'}`}
              className="relative z-10 flex items-center gap-1 tabular-nums"
              onClick={open}
            >
              <RiUserLine aria-hidden size={12} />
              {compactCount(p.followers)}
            </span>
          </Tooltip>
        </div>
      </div>
      <FollowButton id={`recent-follow-${p.name}`} name={p.name} compact className="relative z-10 shrink-0 self-center" />
      {peek.at && (
        <Suspense fallback={null}>
          <PersonCard id={`recent-peek-${p.name}`} person={p} at={peek.at} follow hold={peek.hold} />
        </Suspense>
      )}
    </article>
  );
}

function RecentlyOffline({ liveKey }: { liveKey: string | null }) {
  const recent = useQuery({
    queryKey: ['recent'],
    queryFn: api.recent,
    refetchInterval: PEOPLE_POLL_MS
  });
  const seenKey = useRef<string | null>(null);
  const { refetch } = recent;
  const [skeletonCount] = useState(recentSkeletonCount);

  useEffect(() => {
    if (liveKey === null) return;
    if (seenKey.current !== null && seenKey.current !== liveKey) void refetch();
    seenKey.current = liveKey;
  }, [liveKey, refetch]);

  const list: Recent[] = recent.data ?? [];

  useEffect(() => {
    if (!recent.data) return;
    try {
      localStorage.setItem(RECENT_COUNT_KEY, String(list.length));
    } catch {
      return;
    }
  }, [recent.data, list.length]);

  const loading = !recent.data && !recent.error;
  if (loading) {
    if (skeletonCount === 0) return null;
    return (
      <Part id="recent" title="recently offline" line={OFFLINE_LINE} heading="recently offline">
        <Skeleton id="recent-loading" className={RECENT_GRID}>
          {Array.from({ length: skeletonCount }, (_, i) => (
            <div key={i} className={cn(CARD_LINK, 'flex items-center gap-2 p-2.5')}>
              <Bone className="h-10 w-10 shrink-0 rounded-avatar" />
              <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                <Bone className="h-6 w-20 max-w-full" />
                <Bone className="h-4 w-28 max-w-full" />
              </div>
              <Bone className="h-11 w-16 shrink-0" />
            </div>
          ))}
        </Skeleton>
      </Part>
    );
  }
  if (!recent.data || list.length === 0) return null;
  return (
    <Part
      id="recent"
      title="recently offline"
      line={OFFLINE_LINE}
      heading={
        <>
          recently offline
          <span id="recent-count" className={SECTION_COUNT}>
            {list.length}
          </span>
        </>
      }
    >
      <div className={RECENT_GRID}>
        {list.map((p) => (
          <RecentCard key={p.name} person={p} />
        ))}
      </div>
    </Part>
  );
}

function Groups() {
  const query = useQuery({ queryKey: ['explore'], queryFn: homeGroups, refetchInterval: PEOPLE_POLL_MS });
  const groups: Server[] = query.data ? [...query.data.yours, ...query.data.discover].filter((group) => group.mine || group.public !== false) : [];
  const loading = !query.data && !query.error;
  return (
    <Part
      id="home-groups"
      title="groups"
      line={OFFLINE_LINE}
      heading={
        <>
          groups
          {query.data && (
            <span id="groups-count" className={SECTION_COUNT}>
              {groups.length}
            </span>
          )}
        </>
      }
      to="/groups"
      label="all groups"
      linkId="home-groups-more"
    >
      {loading && (
        <Skeleton id="home-groups-loading" className="flex gap-3 overflow-hidden">
          {Array.from({ length: GROUPS_GUESS }, (_, i) => (
            <Bone key={i} className="aspect-square w-[168px] shrink-0 rounded-card max-md:w-[132px]" />
          ))}
        </Skeleton>
      )}
      {query.error && <p className="text-textSecondary">{messageOf(query.error)}</p>}
      {query.data && groups.length === 0 && <p className="text-textSecondary">no groups yet.</p>}
      {groups.length > 0 && (
        <Carousel id="home-groups-row" label="groups" trackClassName={GROUP_ROW}>
          {groups.map((group) => (
            <GroupSquare key={group.name} server={group} id={`home-group-${group.name}`} />
          ))}
        </Carousel>
      )}
    </Part>
  );
}

function MiniBones() {
  return (
    <div className="flex flex-col gap-2 max-md:hidden">
      <Bone className="h-4 w-16" />
      {Array.from({ length: UP_NEXT }, (_, i) => (
        <div key={i} className={cn(CARD, 'grid grid-cols-[148px_minmax(0,1fr)] items-center gap-2.5 p-1.5 max-xl:grid-cols-[120px_minmax(0,1fr)]')}>
          <Bone className="aspect-video rounded-card" />
          <div className="flex flex-col gap-1.5">
            <Bone className="h-4 w-20 max-w-full" />
            <Bone className="h-3 w-28 max-w-full" />
          </div>
        </div>
      ))}
    </div>
  );
}

function HeroSkeleton() {
  return (
    <Skeleton id="loading" className={HERO_ROW}>
      <div className={cn(CARD, 'relative aspect-[2/1] max-md:aspect-square')}>
        <Bone className="absolute inset-0 rounded-none" />
      </div>
      <MiniBones />
    </Skeleton>
  );
}

function MosaicSkeleton() {
  return (
    <Skeleton id="loading" className={MOSAIC}>
      {Array.from({ length: MOSAIC_GUESS }, (_, i) => (
        <Bone key={i} className={cn(TILE[i === 0 ? 'lead' : i < 3 ? 'large' : 'medium'], 'rounded-card')} />
      ))}
    </Skeleton>
  );
}

function useLiveStreams() {
  const streams = useAtomValue(homeStreamsAtom);
  const error = useAtomValue(homeErrorAtom);
  const list = error ? undefined : (streams ?? undefined);
  const ranked = useRanked(list);
  const namesKey = (list ?? []).map((stream) => stream.name).join(',');
  const lead = ranked?.[0]?.name ?? '';
  const cardHover = useCardHover();

  useEffect(() => {
    enterHome();
    return leaveHome;
  }, []);

  return { streams, error, list, ranked, namesKey, lead, cardHover };
}

type Live = ReturnType<typeof useLiveStreams>;

function LiveState({ live, skeleton, children }: { live: Live; skeleton: ReactNode; children: ReactNode }) {
  const { streams, error, list } = live;
  return (
    <>
      {error && (
        <p className="rounded-card border border-decrease/40 bg-decrease/10 px-5 py-4 text-textSecondary" aria-live="polite">
          api is down: {error}
        </p>
      )}
      {!error && !streams && skeleton}
      {list?.length === 0 && (
        <div id="empty" className="rounded-card border border-dashed border-secondaryStroke px-6 py-16 text-center" aria-live="polite">
          <p className="text-textSecondary">nobody is live</p>
          <Link to="/live" className={buttonClassName('primary', 'mt-5')}>
            go live
          </Link>
        </div>
      )}
      <div id="list" className={cn(!list?.length && 'hidden')}>
        {children}
      </div>
    </>
  );
}

function HomeLive({ live }: { live: Live }) {
  const { ranked, cardHover } = live;
  const mobile = useIsMobile();
  const { hero, next, rest } = splitHero(ranked ?? [], mobile ? 0 : UP_NEXT);
  return (
    <LiveState live={live} skeleton={<HeroSkeleton />}>
      {hero && (
        <div id="hero-row" className={cn(HERO_ROW, next.length === 0 && 'md:grid-cols-1 xl:grid-cols-1')}>
          <Hero stream={hero} />
          {next.length > 0 && (
            <div id="up-next" className="flex min-w-0 flex-col gap-2">
              <h3 className="px-0.5 text-xs font-semibold text-textTertiary">up next</h3>
              {next.map((stream) => (
                <MiniCard key={stream.name} stream={stream} {...hoverOf(cardHover, stream.name)} />
              ))}
            </div>
          )}
        </div>
      )}
      {rest.length > 0 && (
        <Carousel id="everyone-live" label="everyone live" title="everyone live" className="mt-6" trackClassName={LIVE_ROW}>
          {rest.map((stream) => (
            <li key={stream.name}>
              <Card stream={stream} featured={false} {...hoverOf(cardHover, stream.name)} />
            </li>
          ))}
        </Carousel>
      )}
    </LiveState>
  );
}

function MosaicTile({ tile, onEnter, onLeave }: { tile: Tile<LiveStream>; onEnter: (pointer: string) => void; onLeave: () => void }) {
  const { stream, rank, share, size } = tile;
  const lead = size === 'lead' || size === 'solo';
  const hovered = useHovered(stream.name);
  return (
    <li className={cn(TILE[size], 'relative min-w-0')} data-rank={rank} data-size={size}>
      <article
        id={`tile-${stream.name}`}
        data-featured={lead ? stream.name : undefined}
        className="group relative h-full overflow-hidden rounded-card border border-primaryStroke bg-black transition-[border-color] duration-150 focus-within:border-primaryBlue hover:border-primaryBlue bubble:border-transparent bubble:focus-within:border-primaryBlue bubble:hover:border-primaryBlue"
        onPointerEnter={(event) => onEnter(event.pointerType)}
        onPointerLeave={onLeave}
      >
        <Link
          to={watchPath(stream.name)}
          state={{ live: true }}
          aria-label={`watch ${stream.name}`}
          className="absolute inset-0 block outline-none"
          onFocus={() => onEnter('keyboard')}
          onBlur={onLeave}
        >
          <span className="absolute inset-0 transition-transform duration-300 ease-out group-hover:scale-105 motion-reduce:transition-none motion-reduce:group-hover:scale-100">
            <StreamPicture stream={stream} eager={rank <= 3} playing={lead || hovered} />
          </span>
          {!lead && <span aria-hidden className="absolute inset-0 bg-gradient-to-t from-black/85 via-black/10 to-transparent" />}
        </Link>
        <span className="pointer-events-none absolute left-2 top-2 z-10 flex items-center gap-1.5">
          {lead && <LiveBadge />}
          <ViewersPill name={stream.name} id={`tile-viewers-${stream.name}`} short className="px-1.5 text-xs" />
          {stream.since && (
            <span className={cn(PILL, 'px-1.5 text-xs tabular-nums', !lead && 'max-md:hidden')}>
              <Uptime since={stream.since} />
            </span>
          )}
        </span>
        <span
          id={`rank-${stream.name}`}
          aria-hidden
          className={cn(
            'pointer-events-none absolute z-10 font-extrabold tabular-nums leading-none text-white/90',
            lead ? 'right-5 top-3 text-4xl max-md:text-3xl' : 'right-3 top-2 text-xl'
          )}
        >
          {rank}
        </span>
        {lead ? (
          <HeroCaption stream={stream} idPrefix="tile-" compact />
        ) : (
          <span className="pointer-events-none absolute inset-x-2.5 bottom-2.5 z-10 flex items-center gap-2 text-white">
            <Face stream={stream} className="h-7 w-7 border-white/20 text-xs" />
            <span className="min-w-0 flex-1">
              <span className="block truncate font-semibold leading-tight">{stream.name}</span>
              {stream.bio && <span className={cn('block truncate text-xs text-white/75', size === 'small' ? 'hidden' : 'max-md:hidden')}>{stream.bio}</span>}
            </span>
          </span>
        )}
        <span
          id={`share-${stream.name}`}
          data-share={share.toFixed(3)}
          aria-hidden
          className="pointer-events-none absolute bottom-0 left-0 z-20 h-1 bg-increase"
          style={{ width: `${(share * 100).toFixed(1)}%` }}
        />
      </article>
    </li>
  );
}

function ActiveStats({ list }: { list: LiveStream[] }) {
  const viewers = useAtomValue(homeViewersAtom);
  const now = useAtomValue(homeNowAtom);
  const watching = list.reduce((sum, stream) => sum + (viewers.get(stream.name) ?? 0), 0);
  const fresh = freshCount(list, now);
  const NUMBER = 'mr-1 text-lg font-semibold tabular-nums text-textPrimary';
  return (
    <p id="active-stats" className="mb-3 flex flex-wrap items-baseline gap-x-5 gap-y-1 text-sm text-textSecondary">
      <span>
        <b id="active-watching" className={NUMBER}>
          {compactCount(watching)}
        </b>
        watching
      </span>
      <span>
        <b className={NUMBER}>{list.length}</b>
        live
      </span>
      {fresh > 0 && (
        <span>
          <b id="active-fresh" className={NUMBER}>
            {fresh}
          </b>
          started in the last 15 min
        </span>
      )}
    </p>
  );
}

function Mosaic({ live }: { live: Live }) {
  const { list, cardHover } = live;
  const viewers = useAtomValue(homeViewersAtom);
  const tiles = useMemo(() => mosaic(list ?? [], (name) => viewers.get(name) ?? null), [list, viewers]);
  const fresh = useMemo(() => justStarted(list ?? []), [list]);
  return (
    <LiveState live={live} skeleton={<MosaicSkeleton />}>
      {list && list.length > 0 && <ActiveStats list={list} />}
      <ul id="mosaic" className={MOSAIC}>
        {tiles.map((tile) => (
          <MosaicTile key={tile.stream.name} tile={tile} {...hoverOf(cardHover, tile.stream.name)} />
        ))}
      </ul>
      {fresh.length > 0 && (
        <Carousel
          id="just-started"
          label="just started"
          title={
            <>
              just started
              <span className="text-sm font-normal text-textTertiary">catch them early</span>
            </>
          }
          className="mt-6"
          trackClassName="[&>li]:w-[280px] max-md:[&>li]:w-[260px]"
        >
          {fresh.map((stream) => (
            <li key={stream.name}>
              <MiniCard stream={stream} idPrefix="fresh-" fresh {...hoverOf(cardHover, stream.name)} />
            </li>
          ))}
        </Carousel>
      )}
    </LiveState>
  );
}

export function HomePage() {
  const live = useLiveStreams();
  const { error, list, ranked, namesKey, lead, cardHover } = live;

  return (
    <PageFrame wide>
      <Part
        id="live"
        title="active streams"
        line={LIVE_LINE}
        to="/active"
        label="all active streams"
        linkId="home-live-more"
        heading={
          <>
            active streams
            {list && (
              <span id="live-count" className={SECTION_COUNT}>
                {list.length}
              </span>
            )}
          </>
        }
      >
        <HomeLive live={live} />
      </Part>
      <HoverPreviews names={namesKey} playing={lead} />
      {!error && <Groups />}
      {ranked && <Followed streams={ranked} playing={lead} cardHover={cardHover} />}
      {!error && <RecentlyOffline liveKey={list ? namesKey : null} />}
    </PageFrame>
  );
}

export function ActivePage() {
  const live = useLiveStreams();
  const { list, namesKey, lead } = live;

  return (
    <PageFrame
      wide
      section="live"
      titleId="active-title"
      title={
        <>
          active streams
          {list && (
            <span id="active-count" className={SECTION_COUNT}>
              {list.length}
            </span>
          )}
        </>
      }
    >
      <section id="active" aria-labelledby="active-title">
        <Mosaic live={live} />
      </section>
      <HoverPreviews names={namesKey} playing={lead} />
    </PageFrame>
  );
}
