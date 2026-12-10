import { RiArrowUpLine, RiCloseLine, RiLoader4Line } from '@remixicon/react';
import { useAtomValue } from 'jotai';
import {
  type FocusEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type SyntheticEvent,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore
} from 'react';
import { createPortal } from 'react-dom';
import { Virtuoso, type VirtuosoHandle } from 'react-virtuoso';

import { type GroupBadge, type Owner } from '@/infra/api';
import { meAtom, openAuthDialog } from '@/infra/atoms/auth-atoms';
import {
  BOT_GROUP,
  type ChatLine,
  type ChatRoom,
  chars,
  chatRoomFor,
  chatSpeakerAtom,
  isBotLine,
  MAX_CHAT_CHARS,
  MAX_CHAT_IMAGES,
  nickAtom,
  nickIsValidAtom,
  setNick
} from '@/infra/atoms/chat-atoms';
import { follow, followingAtom, followingNamesAtom } from '@/infra/atoms/follow-atoms';
import { openProfilePopup } from '@/infra/atoms/profile-popup-atoms';
import { roleColorsAtom } from '@/infra/atoms/room-atoms';
import { type ChatStyle, chatStyleAtom, hideBotsAtom, profilePopupEnabledAtom } from '@/infra/atoms/settings-atoms';
import { openShieldSetup, openUnlockSheet, shieldUnlockOnAtom } from '@/infra/atoms/shield-state';
import { openUserModal } from '@/infra/atoms/user-modal-atoms';
import { FACE_SIZE } from '@/infra/chat-face';
import { EQUES, showWelcomesAtom, type Welcome } from '@/infra/atoms/welcome-atoms';
import { chatBlockOf, FOLLOW_AGE_MS } from '@/infra/chat-standing';
import { trimBlankLines } from '@/infra/code-text';
import { chatBlockState, type ComposerState, fieldDisabled, groupHoldState, READY, standingState } from '@/infra/composer-state';
import { type MediaGone, pictureSrc, shownSrc, whyGone } from '@/infra/chat-video';
import { sealedSensitive } from '@/infra/sealed-urls';
import { pictureKey } from '@/infra/media-gallery';
import { Badge } from '@/shared-components/Badge';
import { Button } from '@/shared-components/Button';
import { ATTACH_ACCEPT, pasteFiles, PendingThumb, PendingVideo, PICTURE_ACCEPT, splitFiles, STREAM_CHAT_VIDEO, STREAM_VIDEO_OFF } from '@/shared-components/ChatAttach';
import { ChatEmbeds } from '@/shared-components/ChatEmbeds';
import { LinkEmbed } from '@/shared-components/LinkEmbed';
import { MediaView } from '@/shared-components/MediaView';
import { ChatLineShape, type ChatLineShapeProps, LineActions, type LineMenuItem, placeOf, quoteWords, ReplyQuote } from '@/shared-components/ChatLine';
import { PlatformBadges, PlatformFace, PlatformMark, PlatformWords, SourcePicker, useChatPicks, useChatSources } from '@/shared-components/ChatSource';
import { bySource, type ChatSourceLine, PLATFORM_WORDS } from '@/infra/chat-source';
import { ReactionChips } from '@/shared-components/Reactions';
import { SearchHit, SearchResults } from '@/shared-components/ChatSearch';
import { ChatLatestButton, ChatPausedBar, isEndKey, FOLLOW_PX, smoothOnPhone, smoothResume, useSettledPause } from '@/shared-components/ChatPausedBar';
import { ScrollFades } from '@/shared-components/ScrollFade';
import { useTouchChat } from '@/infra/mobile';
import { ChatAudioPlayer } from '@/shared-components/ChatAudioPlayer';
import { ChatVideoPlayer } from '@/shared-components/ChatVideoPlayer';
import { useMediaFlush, useOpenMedia } from '@/shared-components/media-context';
import { MediaGallery } from '@/shared-components/MediaGallery';
import { MediaGoneNote } from '@/shared-components/MediaGoneNote';
import { AttachMenu } from '@/shared-components/AttachMenu';
import { PendingVoiceChip, VoiceBar } from '@/shared-components/ChatVoice';
import { useEmoteComplete } from '@/shared-components/EmoteComplete';
import { Face } from '@/shared-components/Face';
import { DropTarget, useFileDrop, useOfferDrop } from '@/shared-components/FileDrop';
import { COMPOSER_SLOT, FIELD_BUTTON, FIELD_BUTTON_SQUARE, FIELD_TAP, IN_PILL, INPUT, INPUT_BUTTON, PILL } from '@/shared-components/input';
import { ComposerSlot } from '@/shared-components/ComposerSlot';
import { LinkedText } from '@/shared-components/LinkedText';
import { SealedMark } from '@/shared-components/shield/SealedMark';
import { SealedMedia } from '@/shared-components/shield/SealedMedia';
import { SealedPlaceholder } from '@/shared-components/shield/SealedPlaceholder';
import { LiveMark } from '@/shared-components/LiveMark';
import { useMentionComplete } from '@/shared-components/MentionComplete';
import { panelClassName } from '@/shared-components/Panel';
import { PersonCard } from '@/shared-components/PersonCard';
import { usePeek } from '@/shared-components/peek';
import { OAuthMark } from '@/shared-components/OAuthMark';
import { CHAT_GRIP, useChatWindowBar } from '@/shared-components/ChatSlot';
import { ChatTextBox, type ComposerElement, isSendKey } from '@/shared-components/ChatTextBox';
import { ChatSkeleton } from '@/shared-components/ChatSkeleton';
import { ChatEmpty } from '@/shared-components/ChatEmpty';
import { Tooltip } from '@/shared-components/Tooltip';
import { useVoiceRecorder } from '@/shared-components/useVoiceRecorder';
import { keepFocus, userScrolling, watchScrollIntent } from '@/infra/keyboard';
import { cn } from '@/utils/cn';

const PEEK_MS = 300;
const GLIDE_MS = 900;

interface ChatPanelProps {
  name: string;
  owner?: Owner | null;
  embedded?: boolean;
  guest?: boolean;
  channel?: string;
  onChannel?: (channel: string) => void;
  headerEnd?: ReactNode;
  sourcesAbove?: boolean;
  lineMark?: (line: ChatLine) => ReactNode;
  lineActions?: (line: ChatLine) => ReactNode;
  lineMenu?: (line: ChatLine) => LineMenuItem[];
  embedMod?: (line: ChatLine) => boolean;
  welcome?: Welcome | null;
  moderates?: boolean;
  className?: string;
}

const SEND_SQUARE = cn('h-8 w-8 shrink-0 px-0 py-0 text-sm tabular-nums max-md:text-[length:max(1rem,16px)]', FIELD_BUTTON, FIELD_BUTTON_SQUARE);
const NICK_BUTTON = cn(INPUT_BUTTON, 'h-[1.875rem] text-sm', FIELD_BUTTON);

function waitWords(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
  return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
}

function useCountdown(until: number): number {
  const subscribe = useCallback(
    (onChange: () => void) => {
      if (until <= Date.now()) return () => {};
      const timer = setInterval(() => {
        onChange();
        if (Date.now() >= until) clearInterval(timer);
      }, 250);
      return () => clearInterval(timer);
    },
    [until]
  );
  return useSyncExternalStore(subscribe, () => {
    const left = until - Date.now();
    return left > 0 ? Math.ceil(left / 1000) : 0;
  });
}

function useMinutesLeft(until: number): number {
  const subscribe = useCallback(
    (onChange: () => void) => {
      if (until <= Date.now()) return () => {};
      const timer = setInterval(() => {
        onChange();
        if (Date.now() >= until) clearInterval(timer);
      }, 1000);
      return () => clearInterval(timer);
    },
    [until]
  );
  return useSyncExternalStore(subscribe, () => {
    const left = until - Date.now();
    return left > 0 ? Math.ceil(left / 60_000) : 0;
  });
}

function useRoleColors(room: ChatRoom): (name: string) => string | undefined {
  const { server, colors } = useAtomValue(roleColorsAtom);
  const ours = room.server !== null && room.server === server;
  return (name) => (ours ? colors.get(name) : undefined);
}

function useSpeakerPress(line: ChatLine) {
  const popup = useAtomValue(profilePopupEnabledAtom);
  const press = (name: HTMLElement) => {
    if (name.ownerDocument === document)
      openProfilePopup({
        name: line.from,
        verified: line.verified,
        oauth_verified: line.oauth_verified,
        avatar: line.avatar
      });
  };
  return { popup, pressable: popup && (line.verified || line.streamer), press };
}

function Speaker({ line, room }: { line: ChatLine; room: ChatRoom }) {
  const peek = usePeek(PEEK_MS);
  const { popup, pressable, press } = useSpeakerPress(line);
  const someone = line.verified || line.streamer;
  const watched = someone
    ? {
        onPointerEnter: (e: ReactPointerEvent<HTMLElement>) => peek.show(e, e.currentTarget.closest('#chat')),
        onPointerLeave: (e: SyntheticEvent<HTMLElement>) => peek.leave(e.currentTarget),
        onFocus: (e: FocusEvent<HTMLElement>) => peek.focus(e, e.currentTarget.closest('#chat')),
        onBlur: peek.blur,
        onKeyDown: peek.keyDown
      }
    : {};
  const roleColor = useRoleColors(room);
  const tint = line.verified ? roleColor(line.from) : undefined;
  const color = tint ? undefined : line.streamer ? 'text-increase' : line.verified ? 'text-primaryBlue' : 'text-decrease';
  const style = tint ? { color: tint } : undefined;
  return (
    <>
      {pressable ? (
        <span
          {...watched}
          role="button"
          tabIndex={0}
          aria-haspopup={popup ? 'dialog' : undefined}
          data-from={line.from}
          onClick={(e) => press(e.currentTarget)}
          onKeyDown={(e) => {
            peek.keyDown(e);
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              press(e.currentTarget);
            }
          }}
          className={cn('cursor-pointer font-semibold', color)}
          style={style}
        >
          {line.from}
        </span>
      ) : (
        <Tooltip content={someone ? null : 'not logged in'}>
          <span {...watched} data-from={line.from} className={cn('font-semibold', color)} style={style}>
            {line.from}
          </span>
        </Tooltip>
      )}
      {someone && line.oauth_verified && <OAuthMark size={14} className="ml-1 align-[-2px]" />}
      {someone && peek.at && (
        <PersonCard
          id={`chat-peek-${line.from}`}
          person={{ name: line.from, verified: line.verified, oauth_verified: line.oauth_verified, avatar: line.avatar, groups: line.groups }}
          at={peek.at}
          hold={peek.hold}
        />
      )}
    </>
  );
}

function SpeakerFace({ line, shape }: { line: ChatLine; shape: ChatStyle }) {
  const { pressable, press } = useSpeakerPress(line);
  const face = <Face name={line.from} version={line.avatar} className={FACE_SIZE[shape]} />;
  if (!pressable) return face;
  return (
    <span aria-hidden data-face-from={line.from} onClick={(e) => press(e.currentTarget)} className="flex cursor-pointer">
      {face}
    </span>
  );
}

function Marks({ line, mine, small }: { line: ChatLine; mine: boolean; small: boolean }) {
  return (
    <>
      {line.groups.map((group) => (
        <Badge key={group.name} group={group} card size={small ? 'xs' : 'sm'} />
      ))}
      {line.streamer && (
        <Tooltip content="streamer">
          <LiveMark role="img" aria-label="streamer" data-streamer-mark size={small ? 'xs' : 'sm'} />
        </Tooltip>
      )}
      {mine && <span className="rounded-control bg-primaryBlue/15 px-1 text-xs uppercase text-primaryBlue">you</span>}
    </>
  );
}

const THUMB_HOVER =
  "relative after:pointer-events-none after:absolute after:inset-0 after:bg-black/25 after:opacity-0 after:transition-opacity after:duration-150 after:content-[''] hover:after:opacity-100 focus-visible:after:opacity-100";

export function ChatImages({ ids, small = false }: { ids: string[]; small?: boolean }) {
  const flush = useMediaFlush();
  const openMedia = useOpenMedia();
  const [view, setView] = useState<{ at: number; host: HTMLElement } | null>(null);
  const [gone, setGone] = useState<Record<string, MediaGone>>({});
  const [sensitive, setSensitive] = useState<Record<string, boolean>>(() => Object.fromEntries(ids.filter(sealedSensitive).map((id) => [id, false])));
  const srcOf = (id: string) => (id in sensitive ? shownSrc(pictureSrc(id)) : pictureSrc(id));
  const failed = (id: string) =>
    void whyGone(srcOf(id)).then((w) => {
      if (w === 'sensitive') setSensitive((all) => (id in all ? all : { ...all, [id]: false }));
      else if (w) setGone((all) => ({ ...all, [id]: w }));
    });
  const open = (i: number, el: HTMLElement) => {
    const id = ids[i];
    const shown = Object.keys(sensitive).filter((k) => sensitive[k]);
    if (id !== undefined && openMedia?.(pictureKey(id), shown)) return;
    setView({ at: i, host: el.ownerDocument.body });
  };

  if (ids.length === 0) return null;
  const many = ids.length > 1;
  const viewer =
    view &&
    createPortal(
      <MediaView
        items={ids.map((id) => ({ kind: 'picture', id }))}
        at={view.at}
        shown={Object.keys(sensitive).filter((k) => sensitive[k])}
        onStep={(by) => setView((cur) => (cur ? { ...cur, at: (cur.at + by + ids.length) % ids.length } : cur))}
        onClose={() => setView(null)}
      />,
      view.host
    );
  if (flush) {
    const odd = many && ids.length % 2 === 1;
    return (
      <span data-chat-images={ids.length} data-flush="" className={cn('grid w-[240px] max-w-full gap-0.5', many && 'grid-cols-2')}>
        {ids.map((id, i) => {
          const wide = odd && i === ids.length - 1;
          const cell = cn('relative block w-full overflow-hidden', many && (wide ? 'col-span-2 aspect-[2/1]' : 'aspect-square'));
          const why = gone[id];
          if (why) return <MediaGoneNote key={id} why={why} className={cn(cell, 'm-0 justify-center py-3', many && 'flex items-center')} />;
          if (sensitive[id] === false) {
            return (
              <span key={id} data-sensitive={id} className={cn(cell, 'flex flex-col items-center justify-center gap-1 bg-backgroundSecondary', !many && 'aspect-[4/3]')}>
                <span className="relative rounded-control bg-background/70 px-1 text-xs text-textPrimary">sensitive</span>
                <Button size="sm" className="relative" aria-label="show sensitive picture" onClick={() => setSensitive((all) => ({ ...all, [id]: true }))}>
                  show
                </Button>
              </span>
            );
          }
          return (
            <button
              key={id}
              type="button"
              aria-label={many ? `open image ${i + 1} of ${ids.length}` : 'open image'}
              className={cn(THUMB_HOVER, cell, 'focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primaryBlue')}
              onClick={(e) => open(i, e.currentTarget)}
            >
              <img
                src={srcOf(id)}
                alt=""
                loading="lazy"
                decoding="async"
                onError={() => failed(id)}
                className={many ? 'block h-full w-full object-cover' : 'block max-h-[320px] min-h-px w-full object-cover'}
              />
            </button>
          );
        })}
        {viewer}
      </span>
    );
  }
  const first = ids.length <= 2 ? ids.length : Math.ceil(ids.length / 2);
  const rows = [ids.slice(0, first), ids.slice(first)].filter((row) => row.length > 0);
  return (
    <span className={cn('mt-1 flex max-w-full flex-col gap-1', many && 'w-[28rem] overflow-hidden rounded-card')}>
      {rows.map((row, r) => (
        <span key={r} className={cn('flex gap-1', many && (small ? 'h-16' : 'h-24'))}>
          {row.map((id, j) => {
            const i = r * first + j;
            const why = gone[id];
            if (why) return <MediaGoneNote key={id} why={why} className={many ? 'min-w-0 flex-1 justify-center' : undefined} />;
            if (sensitive[id] === false) {
              return (
                <span
                  key={id}
                  data-sensitive={id}
                  className={cn(
                    'relative flex flex-col items-center justify-center gap-1 overflow-hidden bg-backgroundTertiary',
                    many ? 'min-w-0 flex-1' : cn('rounded-card', small ? 'h-20 w-32 max-w-full' : 'h-[7.5rem] w-48 max-w-full')
                  )}
                >
                  <span className="relative rounded-control bg-background/70 px-1 text-xs text-textPrimary">sensitive</span>
                  <Button size="sm" className="relative" aria-label="show sensitive picture" onClick={() => setSensitive((all) => ({ ...all, [id]: true }))}>
                    show
                  </Button>
                </span>
              );
            }
            return (
              <button
                key={id}
                type="button"
                aria-label={many ? `open image ${i + 1} of ${ids.length}` : 'open image'}
                className={cn(THUMB_HOVER, many ? 'min-w-0 flex-1' : 'block max-w-full overflow-hidden rounded-card')}
                onClick={(e) => open(i, e.currentTarget)}
              >
                <img
                  src={srcOf(id)}
                  alt=""
                  loading="lazy"
                  decoding="async"
                  onError={() => failed(id)}
                  className={many ? 'h-full w-full object-cover' : cn('block max-w-full object-contain', small ? 'max-h-20' : 'max-h-[7.5rem]')}
                />
              </button>
            );
          })}
        </span>
      ))}
      {viewer}
    </span>
  );
}

const BOT_BADGE: GroupBadge = { name: BOT_GROUP, badge: 'BOT', color: '#5865f2' };

function WelcomeLine({ welcome }: { welcome: Welcome }) {
  const hideBots = useAtomValue(hideBotsAtom);
  const show = useAtomValue(showWelcomesAtom);
  const [at] = useState(() => Date.now());
  if (!welcome.on || hideBots || !show) return null;
  return <EquesLine message={welcome.message} at={at} attrs={{ id: 'chat-welcome', 'data-bot': true, 'data-welcome': '' }} />;
}

export function EquesLine({ message, at, attrs }: { message: string; at: number; attrs: ChatLineShapeProps['attrs'] }) {
  const shape = useAtomValue(chatStyleAtom);
  return (
    <ChatLineShape
      shape={shape}
      mine={false}
      at={at}
      name={EQUES}
      crowd
      who={
        <>
          <span data-from={EQUES} className="font-semibold normal-case text-textSecondary">
            {EQUES}
          </span>
          <span className="ml-1 inline-flex items-center gap-1 align-middle">
            <Badge group={BOT_BADGE} size={shape === 'bubbles' ? 'xs' : 'sm'} />
          </span>
        </>
      }
      face={<img src="/icon-192.png?v=3" alt={EQUES} draggable={false} className="h-8 w-8 shrink-0 rounded-avatar border border-primaryStroke object-cover" />}
      words={
        <span className="whitespace-pre-wrap">
          <LinkedText text={message} />
        </span>
      }
      attrs={attrs}
      first
      bucket
    />
  );
}

interface ChatRowProps {
  line: ChatLine;
  room: ChatRoom;
  shape: ChatStyle;
  mine: boolean;
  me: string | null | undefined;
  first: boolean;
  bucket: boolean;
  last: boolean;
  flashed: boolean;
  replyColor: string | undefined;
  replies: boolean;
  reacts: boolean;
  jumps: boolean;
  lineMark?: (line: ChatLine) => ReactNode;
  lineActions?: (line: ChatLine) => ReactNode;
  lineMenu?: (line: ChatLine) => LineMenuItem[];
  lineSide?: (line: ChatLine) => ReactNode;
  hidesEmbed: boolean;
  deletes: boolean;
  bare?: boolean;
  firstInList?: boolean;
}

type ExternalRowProps = { line: ChatLine; source: ChatSourceLine } & Pick<ChatRowProps, 'shape' | 'first' | 'bucket' | 'last' | 'flashed' | 'bare' | 'firstInList'>;

function ExternalRow({ line, source, shape, first, bucket, last, flashed, bare, firstInList }: ExternalRowProps) {
  return (
    <ChatLineShape
      shape={shape}
      mine={false}
      at={line.at}
      name={line.from}
      crowd
      who={
        <>
          <PlatformMark platform={source.platform} />
          <span data-from={line.from} className={cn('font-semibold', !source.color && 'text-textPrimary')} style={source.color ? { color: source.color } : undefined}>
            {line.from}
          </span>
          {source.badges.length > 0 && (
            <span className="ml-1 inline-flex items-center gap-1 align-middle">
              <PlatformBadges badges={source.badges} />
            </span>
          )}
        </>
      }
      face={<PlatformFace platform={source.platform} />}
      words={line.text ? <PlatformWords source={source} text={line.text} /> : null}
      actions={<LineActions reactions={[]} me={null} text={line.text} />}
      flash={flashed}
      attrs={{ 'data-id': line.id, 'data-platform': source.platform }}
      first={first}
      bucket={bucket}
      last={last}
      bare={bare}
      firstInList={firstInList}
    />
  );
}

const ChatRow = memo(function ChatRow({
  line,
  room,
  shape,
  mine,
  me,
  first,
  bucket,
  last,
  flashed,
  replyColor,
  replies,
  reacts,
  jumps,
  lineMark,
  lineActions,
  lineMenu,
  lineSide,
  hidesEmbed,
  deletes,
  bare,
  firstInList
}: ChatRowProps) {
  if (line.source) {
    return (
      <ExternalRow line={line} source={line.source} shape={shape} first={first} bucket={bucket} last={last} flashed={flashed} bare={bare} firstInList={firstInList} />
    );
  }
  const locked = line.sealed && line.lock !== 'ok' ? (line.lock ?? 'pending') : null;
  const sealedMark = line.sealed && !line.pending ? <SealedMark /> : null;
  const mark = line.pending ? undefined : lineMark?.(line);
  return (
    <ChatLineShape
      shape={shape}
      mine={mine}
      at={line.at}
      name={line.from}
      crowd
      who={
        <>
          <Speaker line={line} room={room} />
          <span className="ml-1 inline-flex items-center gap-1 align-middle">
            <Marks line={line} mine={mine && shape !== 'bubbles'} small={shape === 'bubbles'} />
          </span>
        </>
      }
      face={<SpeakerFace line={line} shape={shape} />}
      faced
      words={
        locked ? (
          <SealedPlaceholder state={locked} group />
        ) : line.text || line.pending === 'failed' ? (
          <>
            {line.text && (
              <span className="whitespace-pre-wrap">
                <LinkedText text={line.text} mentions={line.mentions} />
              </span>
            )}
            {line.pending === 'failed' && (
              <span data-not-sent className="ml-1.5 text-xs text-decrease">
                not sent
              </span>
            )}
          </>
        ) : null
      }
      pending={line.pending}
      media={
        line.images.length > 0 || line.video ? (
          <SealedMedia media={line.sealedMedia} ids={line.video ? [...line.images, line.video.id, line.video.poster] : line.images}>
            <MediaGallery line={line}>
              <ChatImages ids={line.images} />
              {line.video && <ChatVideoPlayer video={line.video} />}
            </MediaGallery>
          </SealedMedia>
        ) : undefined
      }
      pictures={
        line.audio || line.text || line.embed ? (
          <>
            {line.audio && (
              <SealedMedia media={line.sealedMedia} ids={[line.audio.id]}>
                <ChatAudioPlayer audio={line.audio} />
              </SealedMedia>
            )}
            <ChatEmbeds text={line.text} />
            <SealedMedia
              media={line.sealedMedia}
              ids={line.embed?.image ? [line.embed.image.id] : []}
              fallback={<LinkEmbed embed={line.embed && { ...line.embed, image: undefined }} text={line.text} />}
            >
              <LinkEmbed embed={line.embed} text={line.text} onHide={hidesEmbed && !line.pending ? () => room.hideEmbed(line) : undefined} />
            </SealedMedia>
          </>
        ) : undefined
      }
      mark={
        sealedMark && mark ? (
          <>
            {mark}
            {sealedMark}
          </>
        ) : (
          (sealedMark ?? mark)
        )
      }
      actions={
        line.pending ? undefined : (
          <LineActions
            onReact={reacts && me ? (emoji) => room.react(line, emoji) : undefined}
            reactions={line.reactions ?? []}
            me={me}
            reactOff={reacts && !me ? 'log in to react' : undefined}
            onReply={replies ? () => room.setReply(line) : undefined}
            extra={lineActions?.(line)}
            text={line.text}
            onDelete={deletes ? () => room.deleteOwn(line) : undefined}
            menu={deletes ? lineMenu?.(line).filter((item) => item.key !== 'delete') : lineMenu?.(line)}
          />
        )
      }
      reactions={
        <ReactionChips
          reactions={line.reactions ?? []}
          me={me}
          onReact={reacts && me ? (emoji) => room.react(line, emoji) : undefined}
          onBlocked={reacts ? () => openAuthDialog('login') : undefined}
        />
      }
      quote={
        line.reply && (
          <ReplyQuote
            shape={shape}
            quote={{
              from: line.reply.from,
              text: line.reply.text,
              avatar: line.reply.avatar ?? null,
              images: line.reply.images ?? 0,
              video: line.reply.video,
              audio: line.reply.audio
            }}
            color={replyColor}
            onJump={jumps ? () => void room.jumpToReply(line.reply!.id) : undefined}
          />
        )
      }
      flash={flashed}
      side={line.pending ? undefined : lineSide?.(line)}
      attrs={{
        'data-id': line.id,
        'data-pending': line.pending,
        'data-reply-to': line.reply?.id,
        'data-streamer': line.streamer || undefined,
        'data-verified': line.verified || undefined,
        'data-bot': isBotLine(line) || undefined,
        'data-groups': line.groups.length ? line.groups.map((g) => g.name).join(' ') : undefined,
        'data-mine': mine || undefined,
        'data-sealed': line.sealed ? '1' : undefined
      }}
      first={first}
      bucket={bucket}
      last={last}
      bare={bare}
      firstInList={firstInList}
    />
  );
});

const FIRST_INDEX = 1_000_000;

interface RowCtx {
  room: ChatRoom;
  shape: ChatStyle;
  flash: string | null;
  me: string | null | undefined;
  myName: string | null;
  asStreamer: boolean;
  roleColor: (name: string) => string | undefined;
  replies: boolean;
  reacts: boolean;
  jumps: boolean;
  lineMark?: (line: ChatLine) => ReactNode;
  lineActions?: (line: ChatLine) => ReactNode;
  lineMenu?: (line: ChatLine) => LineMenuItem[];
  lineSide?: (line: ChatLine) => ReactNode;
  embedMod?: (line: ChatLine) => boolean;
  bare: boolean;
  hasHeader: boolean;
}

function samePrev(lines: readonly ChatLine[], i: number): boolean {
  const line = lines[i]!;
  const prev = lines[i - 1];
  return (
    prev !== undefined &&
    prev.from === line.from &&
    prev.verified === line.verified &&
    prev.streamer === line.streamer &&
    prev.source?.platform === line.source?.platform
  );
}

function rowNode(lines: readonly ChatLine[], i: number, ctx: RowCtx): ReactNode {
  const line = lines[i]!;
  const mine = line.from === ctx.myName && (ctx.asStreamer ? line.streamer : ctx.me ? line.verified : !line.verified && !line.streamer);
  const place = placeOf(line.at, lines[i - 1]?.at, samePrev(lines, i));
  const next = lines[i + 1];
  return (
    <ChatRow
      key={line.id}
      line={line}
      room={ctx.room}
      shape={ctx.shape}
      mine={mine}
      me={ctx.me}
      first={place.first}
      bucket={place.bucket}
      last={!next || placeOf(next.at, line.at, samePrev(lines, i + 1)).first}
      flashed={ctx.flash === line.id}
      replyColor={line.reply?.verified ? ctx.roleColor(line.reply.from) : undefined}
      replies={ctx.replies}
      reacts={ctx.reacts}
      jumps={ctx.jumps}
      lineMark={ctx.lineMark}
      lineActions={ctx.lineActions}
      lineMenu={ctx.lineMenu}
      lineSide={ctx.lineSide}
      hidesEmbed={!!ctx.me && !!line.embed && (mine || !!ctx.embedMod?.(line))}
      deletes={!!ctx.me && mine}
      bare={ctx.bare}
      firstInList={ctx.bare ? !ctx.hasHeader && i === 0 : undefined}
    />
  );
}

function rowTopPad(lines: readonly ChatLine[], i: number, shape: ChatStyle, hasHeader: boolean): string {
  if (!hasHeader && i === 0) return '0px';
  const line = lines[i]!;
  const place = placeOf(line.at, lines[i - 1]?.at, samePrev(lines, i));
  if (shape === 'log') return '0.25rem';
  if (shape === 'blocks') return place.first || line.reply ? '0.375rem' : '0.125rem';
  if (place.first) return 'calc(1px + 0.25rem)';
  return place.bucket ? 'var(--chat-minute-pad)' : 'var(--chat-run-pad)';
}

function useRowCtx(
  name: string,
  room: ChatRoom,
  extra: Pick<RowCtx, 'replies' | 'reacts' | 'jumps' | 'lineMark' | 'lineActions' | 'lineMenu' | 'lineSide' | 'embedMod' | 'bare' | 'hasHeader'>
): RowCtx {
  const shape = useAtomValue(chatStyleAtom);
  const flash = useAtomValue(room.flashAtom);
  const asStreamer = useAtomValue(room.asStreamerAtom);
  const speaker = useAtomValue(chatSpeakerAtom);
  const me = useAtomValue(meAtom);
  const roleColor = useRoleColors(room);
  return { room, shape, flash, me, myName: asStreamer ? name : speaker, asStreamer, roleColor, ...extra };
}

export function RoomLines({
  name,
  room,
  lines,
  lineMark,
  lineActions,
  lineMenu,
  lineSide,
  embedMod,
  replies = false,
  reacts = false,
  jumps = false
}: {
  name: string;
  room: ChatRoom;
  lines: readonly ChatLine[];
  lineMark?: (line: ChatLine) => ReactNode;
  lineActions?: (line: ChatLine) => ReactNode;
  lineMenu?: (line: ChatLine) => LineMenuItem[];
  lineSide?: (line: ChatLine) => ReactNode;
  embedMod?: (line: ChatLine) => boolean;
  replies?: boolean;
  reacts?: boolean;
  jumps?: boolean;
}) {
  const ctx = useRowCtx(name, room, { replies, reacts, jumps, lineMark, lineActions, lineMenu, lineSide, embedMod, bare: false, hasHeader: false });
  return <>{lines.map((_, i) => rowNode(lines, i, ctx))}</>;
}

function LogHeader({ context }: { context: ReactNode }) {
  return <>{context}</>;
}

const WITH_HEADER = { Header: LogHeader };
const NO_HEADER = {};

function ChatLog({
  name,
  room,
  lines,
  header,
  scrollTick,
  lineMark,
  lineActions,
  lineMenu,
  lineSide,
  embedMod,
  replies = false,
  reacts = false,
  jumps = false
}: {
  name: string;
  room: ChatRoom;
  lines: readonly ChatLine[];
  header: ReactNode;
  scrollTick: number;
  lineMark?: (line: ChatLine) => ReactNode;
  lineActions?: (line: ChatLine) => ReactNode;
  lineMenu?: (line: ChatLine) => LineMenuItem[];
  lineSide?: (line: ChatLine) => ReactNode;
  embedMod?: (line: ChatLine) => boolean;
  replies?: boolean;
  reacts?: boolean;
  jumps?: boolean;
}) {
  const hasHeader = header !== null && header !== undefined && header !== false;
  const ctx = useRowCtx(name, room, { replies, reacts, jumps, lineMark, lineActions, lineMenu, lineSide, embedMod, bare: true, hasHeader });
  const vref = useRef<VirtuosoHandle | null>(null);
  const scroller = useRef<HTMLElement | null>(null);
  const resizer = useRef<ResizeObserver | null>(null);
  const following = useRef(true);
  const gliding = useRef(false);
  const glideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const unhook = useRef<(() => void) | null>(null);
  const anchorRef = useRef<{ id: string; top: number } | null>(null);
  const lastTop = useRef(0);
  const snapFrame = useRef(0);
  const touch = useTouchChat();

  const firstId = lines[0]?.id;
  const [pre, setPre] = useState({ firstId, restore: false });
  if (firstId !== pre.firstId) {
    const oldIdx = pre.firstId !== undefined ? lines.findIndex((l) => l.id === pre.firstId) : -1;
    setPre({ firstId, restore: oldIdx > 0 });
  }

  const toBottom = useCallback(() => {
    const el = scroller.current;
    if (!el || el.scrollHeight - el.scrollTop - el.clientHeight > el.clientHeight) vref.current?.scrollToIndex({ index: 'LAST', align: 'end' });
    if (el) el.scrollTop = el.scrollHeight;
  }, []);

  const stopGlide = useCallback(() => {
    gliding.current = false;
    if (glideTimer.current) clearTimeout(glideTimer.current);
    glideTimer.current = null;
  }, []);

  const repin = useCallback(() => {
    if (!following.current || gliding.current) return;
    cancelAnimationFrame(snapFrame.current);
    const pass = (left: number) => {
      const el = scroller.current;
      if (!following.current || gliding.current || (el && userScrolling(el))) return;
      toBottom();
      if (left > 0) snapFrame.current = requestAnimationFrame(() => pass(left - 1));
      else if (el && el.scrollHeight - el.scrollTop - el.clientHeight > 1) el.scrollTop = el.scrollHeight;
    };
    snapFrame.current = requestAnimationFrame(() => pass(4));
  }, [toBottom]);

  const settle = useCallback(() => {
    const el = scroller.current;
    if (!touch || !el || following.current || gliding.current) return;
    if (el.scrollHeight - el.scrollTop - el.clientHeight > FOLLOW_PX) return;
    following.current = true;
    room.setFollowing(true);
    toBottom();
  }, [touch, room, toBottom]);

  useEffect(() => {
    const view = window.visualViewport;
    if (!touch || !view) return;
    let frame = 0;
    const again = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        repin();
        settle();
      });
    };
    view.addEventListener('resize', again);
    return () => {
      cancelAnimationFrame(frame);
      view.removeEventListener('resize', again);
    };
  }, [touch, repin, settle]);

  const setScroller = useCallback(
    (el: HTMLElement | null) => {
      scroller.current = el;
      resizer.current?.disconnect();
      unhook.current?.();
      unhook.current = null;
      if (!el) return;
      resizer.current = new ResizeObserver((seen) => {
        if (following.current && !gliding.current && !userScrolling(el)) el.scrollTop = el.scrollHeight;
        if (seen.some((s) => s.target === el)) {
          repin();
          settle();
        }
      });
      resizer.current.observe(el);
      const rows = el.querySelector('[data-testid="virtuoso-item-list"]');
      if (rows) resizer.current.observe(rows);
      const grab = () => {
        if (!gliding.current) return;
        stopGlide();
        following.current = false;
        room.setFollowing(false);
      };
      let held = true;
      let holdFrame = 0;
      const hold = () => {
        if (holdFrame) return;
        holdFrame = requestAnimationFrame(() => {
          holdFrame = 0;
          const off = el.scrollHeight - el.scrollTop - el.clientHeight > 1;
          const slip = off && held;
          held = !off;
          if (slip && following.current && !gliding.current && !userScrolling(el)) el.scrollTop = el.scrollHeight;
        });
      };
      el.addEventListener('wheel', grab, { passive: true });
      el.addEventListener('touchstart', grab, { passive: true });
      el.addEventListener('pointerdown', grab);
      el.addEventListener('scroll', hold, { passive: true });
      const unwatch = watchScrollIntent(el);
      unhook.current = () => {
        unwatch();
        el.removeEventListener('scroll', hold);
        cancelAnimationFrame(holdFrame);
        el.removeEventListener('wheel', grab);
        el.removeEventListener('touchstart', grab);
        el.removeEventListener('pointerdown', grab);
      };
    },
    [repin, settle, stopGlide, room]
  );

  const scrollerRef = useCallback((el: HTMLElement | Window | null) => setScroller(el instanceof HTMLElement ? el : null), [setScroller]);

  const onScroll = useCallback(
    (e: SyntheticEvent<HTMLElement>) => {
      const el = e.currentTarget;
      room.noteScroll(el.scrollTop);
      const rose = el.scrollTop < lastTop.current - 1;
      lastTop.current = el.scrollTop;
      if (following.current && !gliding.current && rose && userScrolling(el) && el.scrollHeight - el.scrollTop - el.clientHeight > FOLLOW_PX) {
        following.current = false;
        room.setFollowing(false);
      }
      if (following.current) {
        anchorRef.current = null;
        return;
      }
      const top = el.getBoundingClientRect().top;
      for (const row of el.querySelectorAll('[data-id]')) {
        const dy = row.getBoundingClientRect().top - top;
        if (dy >= 0) {
          anchorRef.current = { id: row.getAttribute('data-id') ?? '', top: dy };
          return;
        }
      }
    },
    [room]
  );

  useLayoutEffect(() => {
    if (!pre.restore) return;
    const target = anchorRef.current;
    const el = scroller.current;
    if (!target || !el) return;
    let frame = 0;
    const fix = (passes: number) => {
      const row = el.querySelector(`[data-id="${CSS.escape(target.id)}"]`);
      if (row instanceof HTMLElement) {
        const off = row.getBoundingClientRect().top - el.getBoundingClientRect().top - target.top;
        if (Math.abs(off) > 0.5) el.scrollTop += off;
      }
      if (passes > 0) frame = requestAnimationFrame(() => fix(passes - 1));
    };
    frame = requestAnimationFrame(() => fix(3));
    return () => cancelAnimationFrame(frame);
  }, [pre]);

  useEffect(() => {
    const plan = room.takeScrollPlan();
    const v = vref.current;
    if (!v || !plan || plan === 'keep') return;
    if (plan === 'bottom') {
      following.current = true;
      requestAnimationFrame(() => toBottom());
    } else if (plan === 'smooth') {
      following.current = true;
      stopGlide();
      gliding.current = true;
      glideTimer.current = setTimeout(() => {
        stopGlide();
        if (following.current) toBottom();
      }, GLIDE_MS);
      const el = scroller.current;
      requestAnimationFrame(() => el?.scrollTo({ top: el.scrollHeight, behavior: 'smooth' }));
    } else if (typeof plan === 'object') {
      const idx = lines.findIndex((l) => l.id === plan.id);
      if (idx >= 0) {
        following.current = false;
        v.scrollToIndex({ index: idx, align: 'center' });
      }
    }
  }, [room, lines, scrollTick, toBottom, stopGlide]);

  useEffect(
    () => () => {
      resizer.current?.disconnect();
      unhook.current?.();
      stopGlide();
      cancelAnimationFrame(snapFrame.current);
    },
    [stopGlide]
  );

  return (
    <Virtuoso
      ref={vref}
      scrollerRef={scrollerRef}
      style={{ height: '100%' }}
      data={lines as ChatLine[]}
      firstItemIndex={FIRST_INDEX}
      initialTopMostItemIndex={{ index: Math.max(0, lines.length - 1), align: 'end' }}
      followOutput={false}
      atBottomThreshold={FOLLOW_PX}
      atBottomStateChange={(atBottom) => {
        if (!atBottom) {
          repin();
          return;
        }
        stopGlide();
        following.current = true;
        room.setFollowing(true);
      }}
      totalListHeightChanged={repin}
      startReached={() => void room.loadOlder()}
      onScroll={onScroll}
      computeItemKey={(_, line) => line.id}
      increaseViewportBy={{ top: 900, bottom: 900 }}
      components={hasHeader ? WITH_HEADER : NO_HEADER}
      context={header}
      itemContent={(index) => {
        const i = index - FIRST_INDEX;
        return <div style={{ paddingTop: rowTopPad(lines, i, ctx.shape, hasHeader) }}>{rowNode(lines, i, ctx)}</div>;
      }}
    />
  );
}

export function ChatPanel({
  name,
  owner = null,
  embedded = false,
  guest = false,
  channel,
  onChannel,
  headerEnd,
  sourcesAbove = false,
  lineMark,
  lineActions,
  lineMenu,
  embedMod,
  welcome = null,
  moderates = false,
  className
}: ChatPanelProps) {
  const server = channel !== undefined;
  const bar = useChatWindowBar();
  const fileRef = useRef<HTMLInputElement | null>(null);
  const textRef = useRef<ComposerElement | null>(null);
  const linesRef = useRef<HTMLDivElement | null>(null);
  const sendKeepsFocus = useRef(false);
  const room = chatRoomFor(name, server);
  const allLines = useAtomValue(room.visibleLinesAtom);
  const sources = useChatSources(name, server);
  const [picks, togglePick] = useChatPicks(sources);
  const lines = useMemo(() => bySource(allLines, picks, sources), [allLines, picks, sources]);
  const picker = server || sourcesAbove ? null : <SourcePicker sources={sources} picks={picks} onToggle={togglePick} />;
  const elsewhere = sources.length > 0 && !picks.includes('slop') ? picks.map((p) => PLATFORM_WORDS[p]).join(' or ') : null;
  const total = useAtomValue(room.linesAtom).length;
  const loaded = useAtomValue(room.loadedAtom);
  const hiddenBots = useAtomValue(room.hiddenBotLinesAtom);
  const shape = useAtomValue(chatStyleAtom);
  const count = useAtomValue(room.countAtom);
  const phase = useAtomValue(room.phaseAtom);
  const reader = useAtomValue(room.readerAtom);
  const mode = useAtomValue(room.modeAtom);
  const standing = useAtomValue(room.standingAtom);
  const follows = useAtomValue(followingNamesAtom).has(name);
  const followedOn = useAtomValue(followingAtom)?.find((f) => f.name === name)?.followed_at;
  const followedAt = follows ? (followedOn ? Date.parse(followedOn) || 0 : 0) : null;
  const ageUntil = mode === 'followers_1h' && followedAt !== null ? followedAt + FOLLOW_AGE_MS : 0;
  const ageLeft = useMinutesLeft(ageUntil);
  const draft = useAtomValue(room.draftAtom);
  const pictures = useAtomValue(room.picturesAtom);
  const video = useAtomValue(room.videoAtom);
  const voice = useAtomValue(room.voiceAtom);
  const sending = useAtomValue(room.sendingAtom);
  const takesVideos = server || STREAM_CHAT_VIDEO;
  const replyTo = useAtomValue(room.replyAtom);
  const replyColor = useRoleColors(room)(replyTo?.verified ? replyTo.from : '');
  const notice = useAtomValue(room.noticeAtom);
  const sealHold = useAtomValue(room.sealHoldAtom);
  const unlockOn = useAtomValue(shieldUnlockOnAtom);
  const [followBusy, setFollowBusy] = useState(false);
  const nick = useAtomValue(nickAtom);
  const nickOk = useAtomValue(nickIsValidAtom);
  const canSend = useAtomValue(room.canSendAtom);
  const asStreamer = useAtomValue(room.asStreamerAtom);
  const speaker = useAtomValue(chatSpeakerAtom);
  const me = useAtomValue(meAtom);
  const results = useAtomValue(room.resultsAtom);
  const resultsFor = useAtomValue(room.resultsForAtom);
  const paused = useAtomValue(room.pausedAtom);
  const pinned = useAtomValue(room.pinnedAtom);
  const touch = useTouchChat();
  const linesGap = useCallback(() => {
    const el = linesRef.current?.querySelector<HTMLElement>('[data-virtuoso-scroller]');
    return el ? el.scrollHeight - el.scrollTop - el.clientHeight : null;
  }, []);
  const settled = useSettledPause(paused && !pinned, linesGap, touch);
  const behind = useAtomValue(room.behindAtom);
  const scrollTick = useAtomValue(room.scrollAtom);
  const tier = useAtomValue(room.tierAtom);
  const shake = useAtomValue(room.shakeAtom);
  const wait = useCountdown(useAtomValue(room.waitAtom));
  const aside = useAtomValue(room.guestAtom) && !guest;
  const emotes = useEmoteComplete({ value: draft, onChange: (next) => room.setDraft(next), input: textRef, id: 'chat-emotes' });
  const mentions = useMentionComplete({
    value: draft,
    onChange: (next) => room.setDraft(next),
    input: textRef,
    id: 'chat-mentions',
    emotes,
    ctx: server ? `chat:${name}/${channel}` : `chat:${name}`,
    first: server ? null : name,
    lines,
    hide: BOT_GROUP
  });

  useEffect(() => room.join(owner), [room, owner?.session, owner?.token, me]);

  useEffect(() => {
    if (!guest) return;
    room.setGuest(true);
    return () => room.setGuest(false);
  }, [room, guest]);

  useEffect(() => {
    if (channel !== undefined) room.showChannel(channel);
  }, [room, channel]);

  const open = () => room.open();
  const resume = () => room.resume(touch ? smoothOnPhone() : smoothResume(linesRef.current?.querySelector<HTMLElement>('[data-virtuoso-scroller]') ?? null));
  const showNotice = useCallback((words: string) => room.showNotice(words), [room]);
  const recorder = useVoiceRecorder(showNotice);
  const recording = recorder.phase !== 'idle';

  function pickImage() {
    if (pictures.length >= MAX_CHAT_IMAGES) room.showNotice(`${MAX_CHAT_IMAGES} pictures at most`);
    else fileRef.current?.click();
  }

  function pickVoice() {
    if (!me) openAuthDialog('login');
    else recorder.start();
  }

  useEffect(() => {
    if (replyTo) textRef.current?.focus();
  }, [replyTo]);

  function pickFiles(list: FileList | File[] | null) {
    const { pictures, videos } = splitFiles(list ? [...list] : []);
    if (fileRef.current) fileRef.current.value = '';
    const [first] = videos;
    if (first && !takesVideos) room.showNotice(STREAM_VIDEO_OFF);
    else if (first) room.addVideo(first, videos.length > 1);
    room.addPictures(pictures);
  }

  const needsNick = !owner && !me && (me === null || server) && (phase === 'off' || reader);
  const chatBlock =
    server || owner || moderates || asStreamer || me === undefined || me === name
      ? null
      : chatBlockOf(mode, typeof me === 'string', followedAt, ageLeft > 0 ? ageUntil - ageLeft * 60_000 : ageUntil);
  const held = server || owner || asStreamer ? null : standing;
  const composerState: ComposerState = held
    ? standingState(held)
    : chatBlock
      ? chatBlockState(chatBlock, {
          login: () => openAuthDialog('login'),
          follow: {
            label: 'follow',
            busy: followBusy,
            run: () => {
              setFollowBusy(true);
              void follow(name).then((ok) => {
                setFollowBusy(false);
                if (!ok) room.showNotice('not followed');
              });
            }
          }
        })
      : sealHold
        ? groupHoldState(sealHold, { setup: () => openShieldSetup(), unlock: () => (unlockOn ? openUnlockSheet() : openUserModal('security')) })
        : READY;
  const stopped = fieldDisabled(composerState);
  const left = MAX_CHAT_CHARS - chars(trimBlankLines(draft));
  const waiting = !loaded && total === 0;
  const emptyWords = elsewhere ? `nothing from ${elsewhere} yet.` : hiddenBots ? `only bots so far, ${hiddenBots} lines hidden.` : 'nothing yet. say something.';
  const canUpload = !needsNick && !stopped && !recording;
  const takeDropped = (files: File[]) => {
    textRef.current?.focus();
    pickFiles(files);
  };
  const deferred = useOfferDrop(takeDropped, canUpload);
  const drop = useFileDrop(canUpload && !deferred ? takeDropped : null);
  const heldLeft = useCountdown(held && !held.banned ? held.until : 0);
  useEffect(() => {
    if (held && !held.banned && heldLeft <= 0) room.endStanding(held);
  }, [room, held, heldLeft]);

  if (aside) {
    return (
      <aside
        id="chat"
        data-phase={phase}
        data-away=""
        className={embedded ? cn('flex flex-col', className) : panelClassName(cn('flex min-h-[320px] flex-col', className))}
      >
        {bar && (
          <header
            onPointerDown={bar.grip}
            title="drag to move"
            className={cn(
              'flex cursor-move items-center justify-between gap-3 border-b border-primaryStroke bubble:border-transparent py-1.5 pl-3 pr-1 text-sm',
              CHAT_GRIP
            )}
          >
            <span className="truncate font-semibold">chat</span>
            <span className="flex items-center gap-1">
              {bar.clear}
              {bar.close}
            </span>
          </header>
        )}
        <p className="m-auto px-6 text-center text-textTertiary">the chat is out in your stream's window. it is back here when that closes.</p>
      </aside>
    );
  }

  return (
    <aside
      id="chat"
      data-card-beside=""
      data-phase={phase}
      data-room={room.key}
      className={embedded ? cn('relative flex flex-col', className) : panelClassName(cn('relative flex min-h-[320px] flex-col bubble:border-transparent', className))}
      {...drop.handlers}
      onPaste={canUpload ? (e) => pasteFiles(e, pickFiles) : undefined}
    >
      {!embedded && (
        <header
          onPointerDown={bar?.grip}
          title={bar ? 'drag to move' : undefined}
          className={cn(
            'flex items-center justify-between gap-3 border-b border-primaryStroke px-3 py-1.5 text-sm bubble:border-transparent max-md:sr-only',
            bar && cn('cursor-move pr-1', CHAT_GRIP)
          )}
        >
          <span id={server ? 'channel' : undefined} className="truncate font-semibold">
            {server ? `#${channel}` : 'chat'}
          </span>
          <span className="flex min-w-0 items-center gap-3">
            {picker && <span className="flex max-md:hidden">{picker}</span>}
            {headerEnd}
            <span id="chat-count" className="sr-only">
              {count} here · {phase === 'open' ? 'live' : phase}
            </span>
            {bar && (
              <span className="flex items-center gap-1">
                {bar.clear}
                {bar.close}
              </span>
            )}
          </span>
        </header>
      )}

      {picker && (
        <div
          data-chat-source-bar
          className={cn('flex shrink-0 items-center justify-end border-b border-primaryStroke px-2 py-1 bubble:border-transparent', !embedded && 'md:hidden')}
        >
          {picker}
        </div>
      )}

      <div className="relative flex min-h-0 flex-1 flex-col">
        <div className={cn('relative flex min-h-0 flex-1 flex-col', results && 'invisible')}>
          <div
            id="chat-lines"
            ref={linesRef}
            role="log"
            aria-live="polite"
            data-style={shape}
            onKeyDown={(e) => {
              if (!paused || !isEndKey(e)) return;
              e.preventDefault();
              resume();
            }}
            className={cn(
              'min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 py-1 text-sm',
              shape === 'bubbles' ? 'leading-tight' : 'leading-snug',
              !waiting && lines.length === 0 && 'flex flex-col'
            )}
          >
            {waiting && <ChatSkeleton shape={shape} />}
            {!waiting && lines.length === 0 && (
              <div className={cn('flex flex-1 flex-col', shape === 'log' ? 'gap-1' : shape === 'bubbles' ? 'gap-px' : 'gap-0.5')}>
                {!server && welcome && <WelcomeLine key={room.key} welcome={welcome} />}
                <ChatEmpty>{emptyWords}</ChatEmpty>
              </div>
            )}
            {!waiting && lines.length > 0 && (
              <ChatLog
                name={name}
                room={room}
                lines={lines}
                scrollTick={scrollTick}
                header={!server && welcome ? <WelcomeLine key={room.key} welcome={welcome} /> : null}
                lineMark={lineMark}
                lineActions={lineActions}
                lineMenu={lineMenu}
                embedMod={embedMod}
                replies={!needsNick}
                reacts
                jumps
              />
            )}
          </div>
          <ScrollFades target={linesRef} bottom={touch || !paused} />
          {touch ? (
            <ChatLatestButton id="chat-latest" shown={(settled || pinned) && !results} count={behind} onResume={resume} />
          ) : (
            <ChatPausedBar id="chat-latest" paused={paused && !results} count={behind} onResume={resume} />
          )}
        </div>

        {results && (
          <SearchResults id="chat-results" label={resultsFor} count={results.length} onClose={() => room.clearResults()} className="absolute inset-0 text-sm">
            {results.map((line) => {
              const elsewhere = line.channel !== undefined && line.channel !== channel ? line.channel : null;
              return (
                <SearchHit
                  key={line.id}
                  id={line.id}
                  at={line.at}
                  attrs={{ 'data-channel': line.channel }}
                  before={elsewhere !== null && <span className="mr-1.5 text-textTertiary">#{elsewhere}</span>}
                  who={<span className="font-semibold text-primaryBlue">{line.from}</span>}
                  text={line.text}
                  images={line.images.length}
                  video={!!line.video}
                  audio={!!line.audio}
                  onClick={() => {
                    if (elsewhere !== null) onChannel?.(elsewhere);
                    room.clearResults();
                    void room.openLine(line.id, line.channel);
                  }}
                />
              );
            })}
          </SearchResults>
        )}
      </div>

      <footer data-dock className="border-t border-primaryStroke p-2 bubble:border-transparent bubble:md:p-[7px]">
        {needsNick && composerState.kind === 'ready' ? (
          <ComposerSlot
            id="chat"
            state={READY}
            flash={notice}
            onFlashClear={() => room.clearNotice()}
            empty={!nick}
            placeholder="nickname"
            className={cn('flex flex-wrap gap-2', PILL)}
            slotClassName={COMPOSER_SLOT}
            sendClassName={NICK_BUTTON}
            actionClassName={NICK_BUTTON}
            lead={
              <label htmlFor="chat-nick" className="sr-only">
                your nick
              </label>
            }
            field={(slot) => (
              <input
                id="chat-nick"
                value={nick}
                onChange={(e) => {
                  setNick(e.target.value);
                  room.clearNotice();
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && nickOk) open();
                }}
                placeholder={slot.placeholder}
                aria-describedby={slot['aria-describedby']}
                data-shake={slot['data-shake']}
                maxLength={24}
                autoComplete="off"
                className={cn(INPUT, 'h-[1.875rem] min-w-0 flex-1 text-sm', IN_PILL, slot.className)}
              />
            )}
            send={
              <Button id="chat-join" variant="primary" className={NICK_BUTTON} disabled={!nickOk} onClick={open}>
                join
              </Button>
            }
          />
        ) : (
          <>
            <label htmlFor="chat-text" className="sr-only">
              your message
            </label>
            {replyTo && (
              <div
                id="chat-replying"
                data-reply-to={replyTo.id}
                className="mb-1.5 flex items-center gap-2 border-l-2 border-primaryBlue bg-backgroundTertiary py-0.5 pl-2 text-xs"
              >
                <span className="min-w-0 flex-1 truncate text-textSecondary">
                  replying to{' '}
                  <span className={cn('font-semibold', !replyColor && 'text-textPrimary')} style={replyColor ? { color: replyColor } : undefined}>
                    {replyTo.from}
                  </span>
                  <span className="sr-only">: {quoteWords({ text: replyTo.text, images: replyTo.images.length, video: !!replyTo.video, audio: !!replyTo.audio })}</span>
                </span>
                <Tooltip content="cancel reply">
                  <button
                    type="button"
                    id="chat-reply-cancel"
                    aria-label="cancel reply"
                    className="flex h-6 w-6 shrink-0 items-center justify-center text-textTertiary hover:text-textPrimary max-md:h-11 max-md:w-11"
                    onClick={() => {
                      room.setReply(null);
                      textRef.current?.focus();
                    }}
                  >
                    <RiCloseLine aria-hidden size={14} />
                  </button>
                </Tooltip>
              </div>
            )}
            {voice && (
              <div className="mb-2 flex">
                <PendingVoiceChip voice={voice} sending={sending} idPrefix="chat" onRemove={() => room.attach.removeVoice()} onRetry={() => room.attach.retryVoice()} />
              </div>
            )}
            {(pictures.length > 0 || video) && (
              <div id="chat-picture-preview" className="mb-2 flex flex-wrap gap-2">
                {video && <PendingVideo clip={video} sending={sending} onRemove={() => room.removeVideo()} />}
                {pictures.map((picture) => (
                  <PendingThumb key={picture.key} picture={picture} sending={sending} onRemove={() => room.removePicture(picture.key)} />
                ))}
              </div>
            )}
            <ComposerSlot
              id="chat"
              state={composerState}
              flash={notice}
              onFlashClear={() => room.clearNotice()}
              empty={!draft}
              count={left}
              countId="chat-left"
              placeholder="comment"
              className={cn('flex items-end gap-2', PILL, 'bubble:has-[[data-composer][data-multi]]:rounded-card')}
              slotClassName={cn(COMPOSER_SLOT, IN_PILL, FIELD_BUTTON, FIELD_BUTTON_SQUARE)}
              sendClassName={SEND_SQUARE}
              actionClassName={cn(INPUT_BUTTON, 'h-8 shrink-0 py-0 text-sm', FIELD_BUTTON)}
              fieldClassName={FIELD_TAP}
              attrs={held ? { id: 'chat-standing', 'data-standing': held.banned ? 'banned' : 'timeout', 'data-left': held.banned ? undefined : heldLeft } : undefined}
              lead={
                <input
                  ref={fileRef}
                  id="chat-picture-file"
                  type="file"
                  accept={takesVideos ? ATTACH_ACCEPT : PICTURE_ACCEPT}
                  multiple
                  className="hidden"
                  onChange={(e) => pickFiles(e.target.files)}
                />
              }
              lists={
                <>
                  {emotes.list}
                  {mentions.list}
                </>
              }
              attach={
                !recording && (
                  <AttachMenu
                    id="chat-picture"
                    className={cn(COMPOSER_SLOT, IN_PILL, FIELD_BUTTON, FIELD_BUTTON_SQUARE)}
                    onImage={pickImage}
                    onVoice={pickVoice}
                    composer={textRef}
                    group={server ? name : null}
                  />
                )
              }
              replace={
                recording
                  ? (error) => (
                      <VoiceBar
                        recorder={recorder}
                        idPrefix="chat"
                        sendClassName={SEND_SQUARE}
                        sendSlot={error}
                        onSend={(clip) => {
                          room.attach.addVoice(clip.blob, clip.durationMs, clip.peaks);
                          void room.send();
                        }}
                      />
                    )
                  : undefined
              }
              field={(slot) => (
                <ChatTextBox
                  ref={textRef}
                  id="chat-text"
                  value={draft}
                  {...mentions.box}
                  onChange={(e) => {
                    room.setDraft(e.target.value);
                    mentions.box.onSelect(e);
                    room.clearNotice();
                  }}
                  onKeyDown={(e) => {
                    if (mentions.box.onKeyDown(e)) return;
                    if (e.key === 'Escape' && replyTo) {
                      e.preventDefault();
                      e.stopPropagation();
                      room.setReply(null);
                      return;
                    }
                    if (!isSendKey(e)) return;
                    e.preventDefault();
                    if (!stopped) void room.send();
                  }}
                  disabled={slot.disabled}
                  aria-describedby={slot['aria-describedby']}
                  data-shake={slot['data-shake']}
                  placeholder={slot.placeholder}
                  aria-label={`comment as ${asStreamer ? name : speaker}`}
                  autoComplete="off"
                  className={cn(INPUT, 'min-h-8 min-w-0 flex-1 text-sm', IN_PILL, slot.className)}
                />
              )}
              send={
                <Tooltip content={wait > 0 ? `${tier.words}. the next in ${waitWords(wait)}` : 'send'}>
                  <Button
                    id="chat-send"
                    variant={wait > 0 ? 'danger' : 'primary'}
                    className={cn(
                      'h-8 shrink-0 py-0 text-sm tabular-nums max-md:text-[length:max(1rem,16px)]',
                      FIELD_BUTTON,
                      wait > 0 ? 'px-4 max-md:min-w-10 bubble:max-md:min-w-8' : cn('w-8 px-0', FIELD_BUTTON_SQUARE)
                    )}
                    aria-label={wait > 0 ? undefined : 'send'}
                    disabled={!canSend || stopped || left < 0}
                    aria-busy={sending || undefined}
                    data-wait={wait > 0 ? wait : undefined}
                    onPointerDown={(e) => {
                      sendKeepsFocus.current = e.pointerType !== 'mouse' && document.activeElement === textRef.current;
                      keepFocus(e);
                    }}
                    onClick={() => {
                      void room.send();
                      if (sendKeepsFocus.current) textRef.current?.focus();
                      sendKeepsFocus.current = false;
                    }}
                  >
                    {wait > 0 ? (
                      <span key={shake} className="inline-block motion-safe:animate-shake">
                        {waitWords(wait)}
                      </span>
                    ) : sending ? (
                      <span className="relative flex items-center">
                        <RiLoader4Line aria-hidden size={16} className="motion-safe:animate-spin" />
                        <span className="sr-only">sending</span>
                      </span>
                    ) : (
                      <RiArrowUpLine aria-hidden size={18} />
                    )}
                  </Button>
                </Tooltip>
              }
            />
          </>
        )}
      </footer>
      <DropTarget id="chat-drop" shown={drop.over} />
    </aside>
  );
}
