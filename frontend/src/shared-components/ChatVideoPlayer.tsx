import { RiPlayFill } from '@remixicon/react';
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';

import { clockOf } from '@/infra/chat-audio';
import { type ChatVideo, type MediaGone, posterSrc, shownSrc, videoSrc, whyGone } from '@/infra/chat-video';
import { FRAME_CLASS, frameOf, ratioOf, secondsOk } from '@/infra/chat-video-card';
import { MEDIA_SIZED } from '@/infra/keyboard';
import { videoKey } from '@/infra/media-gallery';
import { BlurredPicture } from '@/shared-components/BlurredPicture';
import { Button } from '@/shared-components/Button';
import { useMediaFlush, useOpenMedia } from '@/shared-components/media-context';
import { MediaGoneNote } from '@/shared-components/MediaGoneNote';
import { MediaView } from '@/shared-components/MediaView';
import { Tooltip } from '@/shared-components/Tooltip';
import { CHIP } from '@/shared-components/VideoControls';
import { cn } from '@/utils/cn';

const lengths = new Map<string, Promise<number | null>>();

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

function useSeconds(video: ChatVideo, on: boolean): number | null {
  const known = video.duration_ms ? video.duration_ms / 1000 : null;
  const [read, setRead] = useState<{ id: string; seconds: number | null } | null>(null);
  useEffect(() => {
    if (known !== null || !on) return;
    let live = true;
    let found = lengths.get(video.id);
    if (!found) {
      found = readSeconds(videoSrc(video.id));
      lengths.set(video.id, found);
    }
    void found.then((seconds) => {
      if (live) setRead({ id: video.id, seconds });
    });
    return () => {
      live = false;
    };
  }, [known, on, video.id]);
  return known ?? (read?.id === video.id ? read.seconds : null);
}

export function ChatVideoPlayer({ video, small = false }: { video: ChatVideo; small?: boolean }) {
  const flush = useMediaFlush();
  const openMedia = useOpenMedia();
  const [gone, setGone] = useState<MediaGone | null>(null);
  const [sensitive, setSensitive] = useState<boolean | null>(null);
  const [posterRatio, setPosterRatio] = useState<number | null>(null);
  const [host, setHost] = useState<HTMLElement | null>(null);
  const ratio = ratioOf(video.width, video.height) ?? posterRatio;
  const seconds = useSeconds(video, posterRatio !== null || ratio !== null);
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
  if (gone) return <MediaGoneNote why={gone} className={flush ? 'm-0 w-[220px] max-w-full justify-center py-3' : undefined} />;
  const poster = sensitive === null ? posterSrc(video.poster) : shownSrc(posterSrc(video.poster));
  const frame = cn('relative block max-w-full shrink-0 overflow-hidden bg-black', FRAME_CLASS[frameOf(ratio)], small && 'max-h-48', !flush && 'mt-1 rounded-card');
  const open = (el: HTMLElement) => {
    const shown = sensitive === true ? [video.poster] : [];
    if (openMedia?.(videoKey(video.id), shown)) return;
    setHost(el.ownerDocument.body);
  };
  return (
    <span ref={reportSize} data-chat-video={video.id} data-frame={frameOf(ratio)} data-flush={flush || undefined} className="flex max-w-full">
      {sensitive === false ? (
        <span data-sensitive={video.id} className={cn(frame, 'flex flex-col items-center justify-center gap-1')}>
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
            onClick={(e) => open(e.currentTarget)}
            className={cn(
              frame,
              'group/video flex items-center justify-center focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primaryBlue'
            )}
          >
            <BlurredPicture name={video.id} version={null} src={poster} strong />
            <img
              src={poster}
              alt=""
              draggable={false}
              loading="lazy"
              decoding="async"
              onLoad={(e) => setPosterRatio(ratioOf(e.currentTarget.naturalWidth, e.currentTarget.naturalHeight))}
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
      {host &&
        createPortal(<MediaView items={[{ kind: 'video', video }]} at={0} shown={sensitive === true ? [video.poster] : []} onClose={() => setHost(null)} />, host)}
    </span>
  );
}

function reportSize(el: HTMLElement): () => void {
  const seen = new ResizeObserver(() => el.dispatchEvent(new Event(MEDIA_SIZED)));
  seen.observe(el);
  return () => seen.disconnect();
}
