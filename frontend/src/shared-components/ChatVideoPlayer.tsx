import { RiFilmLine, RiPlayFill } from '@remixicon/react';
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';

import { clockOf } from '@/infra/chat-audio';
import { type ChatVideo, type MediaGone, posterSrc, shownSrc, videoSrc, whyGone } from '@/infra/chat-video';
import { bytesFromRange, isTall, ratioOf, secondsOk, sizeWords } from '@/infra/chat-video-card';
import { MEDIA_SIZED } from '@/infra/keyboard';
import { BlurredPicture } from '@/shared-components/BlurredPicture';
import { Button } from '@/shared-components/Button';
import { MediaView } from '@/shared-components/MediaView';
import { Tooltip } from '@/shared-components/Tooltip';
import { CHIP } from '@/shared-components/VideoControls';
import { cn } from '@/utils/cn';

interface VideoFacts {
  seconds: number | null;
  bytes: number | null;
}

const facts = new Map<string, Promise<VideoFacts>>();

function readSeconds(src: string): Promise<number | null> {
  return new Promise((resolve) => {
    const video = document.createElement('video');
    const done = (seconds: number | null) => {
      clearTimeout(timer);
      video.removeAttribute('src');
      video.load();
      resolve(secondsOk(seconds) ? seconds : null);
    };
    const timer = setTimeout(() => done(null), 15_000);
    video.muted = true;
    video.preload = 'metadata';
    video.addEventListener('loadedmetadata', () => done(video.duration), { once: true });
    video.addEventListener('error', () => done(null), { once: true });
    video.src = src;
    video.load();
  });
}

async function readBytes(src: string): Promise<number | null> {
  try {
    const res = await fetch(src, { headers: { Range: 'bytes=0-0' }, credentials: 'same-origin' });
    void res.body?.cancel();
    return res.status === 206 ? bytesFromRange(res.headers.get('content-range')) : null;
  } catch {
    return null;
  }
}

function factsOf(id: string): Promise<VideoFacts> {
  let found = facts.get(id);
  if (!found) {
    const src = videoSrc(id);
    found = Promise.all([readSeconds(src), readBytes(src)]).then(([seconds, bytes]) => ({ seconds, bytes }));
    facts.set(id, found);
  }
  return found;
}

function useVideoFacts(id: string, on: boolean): VideoFacts {
  const [got, setGot] = useState<VideoFacts & { id: string | null }>({ id: null, seconds: null, bytes: null });
  useEffect(() => {
    if (!on) return;
    let live = true;
    void factsOf(id).then((f) => {
      if (live) setGot({ id, ...f });
    });
    return () => {
      live = false;
    };
  }, [id, on]);
  return got.id === id ? got : { seconds: null, bytes: null };
}

export function ChatVideoPlayer({ video, small = false }: { video: ChatVideo; small?: boolean }) {
  const [gone, setGone] = useState<MediaGone | null>(null);
  const [sensitive, setSensitive] = useState<boolean | null>(null);
  const [ratio, setRatio] = useState<number | null>(null);
  const [host, setHost] = useState<HTMLElement | null>(null);
  const { seconds, bytes } = useVideoFacts(video.id, ratio !== null);
  useEffect(() => {
    let live = true;
    const probe = new Image();
    const onError = () =>
      void whyGone(posterSrc(video.poster)).then((why) => {
        if (!live || !why) return;
        if (why === 'sensitive') setSensitive(false);
        else setGone(why);
      });
    probe.addEventListener('error', onError, { once: true });
    probe.src = posterSrc(video.poster);
    return () => {
      live = false;
      probe.removeEventListener('error', onError);
      probe.src = '';
    };
  }, [video.poster]);
  if (gone) return <MediaGoneNote why={gone} />;
  const poster = sensitive === null ? posterSrc(video.poster) : shownSrc(posterSrc(video.poster));
  const tall = isTall(ratio);
  const size = sizeWords(bytes);
  return (
    <span
      ref={reportSize}
      data-chat-video={video.id}
      data-tall={tall || undefined}
      className={cn('mt-1 flex max-w-full flex-col overflow-hidden rounded-card border border-primaryStroke bg-backgroundSecondary', small ? 'w-[18rem]' : 'w-[28rem]')}
    >
      {sensitive === false ? (
        <span data-sensitive={video.id} className="relative flex aspect-video w-full flex-col items-center justify-center gap-1 overflow-hidden bg-black">
          <span className="relative rounded-control bg-background/70 px-1 text-xs text-textPrimary">sensitive</span>
          <Button size="sm" className="relative" aria-label="show sensitive video" onClick={() => setSensitive(true)}>
            show
          </Button>
        </span>
      ) : (
        <Tooltip content="play">
          <button
            type="button"
            data-chat-video-play=""
            aria-label="play video"
            onClick={(e) => setHost(e.currentTarget.ownerDocument.body)}
            className={cn(
              'group/video relative flex w-full items-center justify-center overflow-hidden bg-black focus-visible:outline-none',
              tall ? (small ? 'aspect-square max-h-[12rem]' : 'aspect-square max-h-[22.5rem]') : 'aspect-video'
            )}
          >
            <BlurredPicture name={video.id} version={null} src={poster} strong />
            <img
              src={poster}
              alt=""
              draggable={false}
              loading="lazy"
              decoding="async"
              onLoad={(e) => setRatio(ratioOf(e.currentTarget.naturalWidth, e.currentTarget.naturalHeight))}
              className="absolute inset-0 h-full w-full object-contain"
            />
            <span className="relative flex h-12 w-12 items-center justify-center rounded-control border border-white/30 bg-black/70 text-white transition-colors duration-150 group-hover/video:bg-black/90 group-focus-visible/video:border-primaryBlue">
              <RiPlayFill aria-hidden size={26} />
            </span>
            {secondsOk(seconds) && (
              <span data-chat-video-length="" className={cn(CHIP, 'pointer-events-none absolute bottom-2 right-2 h-6 px-1.5 text-xs tabular-nums')}>
                {clockOf(seconds * 1000)}
              </span>
            )}
          </button>
        </Tooltip>
      )}
      <span className="flex min-w-0 items-center gap-1.5 px-2 py-1 text-xs text-textTertiary">
        <RiFilmLine aria-hidden size={14} className="shrink-0" />
        <span className="min-w-0 truncate">video</span>
        {size && (
          <span data-chat-video-size="" className="ml-auto shrink-0 tabular-nums">
            {size}
          </span>
        )}
      </span>
      {host && createPortal(<MediaView items={[{ kind: 'video', video, poster }]} at={0} onClose={() => setHost(null)} />, host)}
    </span>
  );
}

function reportSize(el: HTMLElement): () => void {
  const seen = new ResizeObserver(() => el.dispatchEvent(new Event(MEDIA_SIZED)));
  seen.observe(el);
  return () => seen.disconnect();
}

const GONE_WORDS: Record<MediaGone, string> = {
  removed: 'removed',
  'members only': 'members only',
  hidden: 'hidden: adult content is off in this group'
};

export function MediaGoneNote({ why, className }: { why: MediaGone; className?: string }) {
  return (
    <span data-media-gone={why} className={cn('mt-1 inline-flex items-center bg-backgroundTertiary px-2 py-1 text-xs italic text-textSecondary', className)}>
      {GONE_WORDS[why]}
    </span>
  );
}
