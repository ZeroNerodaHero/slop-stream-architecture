import { type Atom, useAtomValue } from 'jotai';
import {
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useRef
} from 'react';

import type { Owner } from '@/infra/api';
import { shapeAtom } from '@/infra/atoms/settings-atoms';
import { emoteImage, faceImage, onEmoteImage } from '@/infra/chat-emote-images';
import { useChatOverlay } from '@/infra/chat-overlay';
import { CHAT_STYLE, chatFacesOf, paintChat } from '@/infra/chat-paint';
import { type Box, type ChatLayer as ChatLayerData, fitOf, isOverlayLayer, isVideoLayer, type Layer, type TextLayer as TextLayerData } from '@/infra/relay';
import { paintText, textShape, textStyleOf } from '@/infra/text-paint';
import { AvatarLayer, type AvatarVoice } from '@/shared-components/AvatarLayer';
import { VideoFrame } from '@/shared-components/VideoFrame';
import { cn } from '@/utils/cn';

const pct = (fraction: number) => `${Math.round(fraction * 1000) / 10}%`;
const CLICK_SLOP = 4;
const NUDGE = 0.01;
const ARROWS: Record<string, readonly [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
const GRIP = 'touch-none select-none [-webkit-touch-callout:none]';
const SEE_THROUGH_ALPHA = 24;
const HANDLE_ROOM = 20;
const PROBE_MS = 32;
const CORNERS = [
  { id: 'nw', sx: -1, sy: -1, className: '-left-px -top-px cursor-nwse-resize border-l-2 border-t-2' },
  { id: 'ne', sx: 1, sy: -1, className: '-right-px -top-px cursor-nesw-resize border-r-2 border-t-2' },
  { id: 'sw', sx: -1, sy: 1, className: '-bottom-px -left-px cursor-nesw-resize border-b-2 border-l-2' },
  { id: 'se', sx: 1, sy: 1, className: '-bottom-px -right-px cursor-nwse-resize border-b-2 border-r-2' }
] as const;

export type LayerKey = 'remove' | 'back' | 'forward';

export interface SceneEdit {
  selectedId: string | null;
  onSelect: (id: string | null) => void;
  boxOf?: (id: string) => Box | undefined;
  onMove: (id: string, from: Box, dx: number, dy: number) => void;
  onResize: (id: string, from: Box, sx: number, sy: number, dx: number, dy: number, free: boolean) => void;
  previewMove?: (id: string, from: Box, dx: number, dy: number) => Box;
  previewResize?: (id: string, from: Box, sx: number, sy: number, dx: number, dy: number, free: boolean) => Box;
  onStream?: (id: string, box: Box) => void;
  onNudge: (id: string, dx: number, dy: number) => void;
  onKey: (id: string, what: LayerKey) => void;
}

export interface MainVideo {
  id: string;
  streamAtom: Atom<MediaStream | null>;
  videoRef: RefObject<HTMLVideoElement | null>;
  slot: number | null;
  muted: boolean;
  volume?: number;
  onPlaying?: () => void;
  onAutoplayBlocked?: () => void;
}

export interface SceneChat {
  name: string;
  owner?: Owner | null;
}

interface SceneViewProps {
  id: string;
  chat?: SceneChat;
  layers: readonly Layer[];
  streamFor: (slot: number) => Atom<MediaStream | null>;
  imageUrl: (asset: number) => string;
  avatar?: AvatarVoice;
  main: MainVideo;
  onPick?: (slot: number) => void;
  edit?: SceneEdit;
  placeholder?: (layer: Layer) => ReactNode;
  clearSlot?: number | null;
  blank?: boolean;
  className?: string;
  children?: ReactNode;
}

interface Probe {
  ctx: CanvasRenderingContext2D | null;
  at: number;
}

function clearAt(box: HTMLElement, cx: number, cy: number, probe: Probe): boolean {
  const r = box.getBoundingClientRect();
  const x = cx - r.left;
  const y = cy - r.top;
  if (x < 0 || y < 0 || x > r.width || y > r.height) return false;
  if (box.getAttribute('aria-pressed') === 'true' && Math.min(x, r.width - x) < HANDLE_ROOM && Math.min(y, r.height - y) < HANDLE_ROOM) return false;
  const video = box.querySelector('video');
  if (!video || video.videoWidth === 0 || video.videoHeight === 0) return false;
  const fill = video.classList.contains('object-cover') ? Math.max : Math.min;
  const scale = fill(r.width / video.videoWidth, r.height / video.videoHeight);
  const vx = (x - (r.width - video.videoWidth * scale) / 2) / scale;
  const vy = (y - (r.height - video.videoHeight * scale) / 2) / scale;
  if (vx < 0 || vy < 0 || vx >= video.videoWidth || vy >= video.videoHeight) return true;
  probe.ctx ??= document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  if (!probe.ctx) return false;
  probe.ctx.clearRect(0, 0, 1, 1);
  probe.ctx.drawImage(video, Math.floor(vx), Math.floor(vy), 1, 1, 0, 0, 1, 1);
  return probe.ctx.getImageData(0, 0, 1, 1).data[3]! < SEE_THROUGH_ALPHA;
}

interface Gesture {
  kind: 'move' | 'resize';
  sx: number;
  sy: number;
  pointerId: number;
  startX: number;
  startY: number;
  box: Box;
  frame: DOMRect;
  shift: boolean;
  moved: boolean;
}

export function SceneView({
  id,
  chat,
  layers,
  streamFor,
  imageUrl,
  avatar,
  main,
  onPick,
  edit,
  placeholder,
  clearSlot = null,
  blank = false,
  className,
  children
}: SceneViewProps) {
  const frame = useRef<HTMLDivElement | null>(null);
  const probe = useRef<Probe>({ ctx: null, at: 0 });
  const clearBox = () => (clearSlot === null ? null : (frame.current?.querySelector<HTMLElement>(`[data-slot="${clearSlot}"]`) ?? null));
  const passThrough = (e: ReactPointerEvent) => {
    const box = clearBox();
    const now = performance.now();
    if (!box || e.buttons !== 0 || now - probe.current.at < PROBE_MS) return;
    probe.current.at = now;
    box.toggleAttribute('data-through', clearAt(box, e.clientX, e.clientY, probe.current));
  };
  const clearOf = (layer: Layer) => clearSlot !== null && isVideoLayer(layer) && layer.slot === clearSlot;
  const held = layers.map((l) => placeholder?.(l) ?? null);
  const hostIndex = main.slot === null ? -1 : layers.findIndex((l, i) => isVideoLayer(l) && l.slot === main.slot && held[i] === null);
  const host = layers[hostIndex];
  const mainVideo = (
    <VideoFrame
      id={main.id}
      streamAtom={main.streamAtom}
      videoRef={main.videoRef}
      muted={main.muted}
      volume={main.volume}
      onPlaying={main.onPlaying}
      onAutoplayBlocked={main.onAutoplayBlocked}
      className={cn(
        'h-full rounded-none border-0',
        host && isVideoLayer(host) && fitOf(host) === 'cover' ? 'object-cover' : 'object-contain',
        host && clearOf(host) && 'bg-transparent'
      )}
    />
  );
  return (
    <div
      ref={frame}
      id={id}
      className={cn('relative isolate aspect-video w-full overflow-hidden rounded-panel border border-primaryStroke bg-black bubble:border-transparent', className)}
      onPointerDown={edit ? (e) => e.target === e.currentTarget && edit.onSelect(null) : undefined}
      onPointerMove={clearSlot === null ? undefined : passThrough}
      onPointerLeave={clearSlot === null ? undefined : () => clearBox()?.removeAttribute('data-through')}
    >
      {layers.length === 0 && !blank && <div className="absolute inset-0">{mainVideo}</div>}
      {layers.map((layer, i) => (
        <LayerBox key={layer.id} layer={layer} frame={frame} edit={edit} onPick={onPick} clear={clearOf(layer)}>
          {held[i] !== null ? (
            held[i]
          ) : i === hostIndex ? (
            mainVideo
          ) : layer.kind === 'avatar' ? (
            avatar && (
              <AvatarLayer
                key={avatar.read ? 'mixer' : 'own'}
                id={`layer-${layer.id}-avatar`}
                wide={layer.w * 16 >= layer.h * 9}
                voice={layer.look ? { ...avatar, look: layer.look } : avatar}
              />
            )
          ) : isVideoLayer(layer) ? (
            <LayerVideo id={`layer-${layer.id}-video`} streamAtom={streamFor(layer.slot)} cover={fitOf(layer) === 'cover'} clear={clearOf(layer)} />
          ) : layer.kind === 'image' ? (
            <img id={`layer-${layer.id}-img`} src={imageUrl(layer.asset)} alt="" draggable={false} className="block h-full w-full object-fill" />
          ) : layer.kind === 'text' ? (
            <TextLayer id={`layer-${layer.id}-text`} layer={layer} frame={frame} />
          ) : layer.kind === 'chat' ? (
            <ChatLayer id={`layer-${layer.id}-chat`} layer={layer} frame={frame} chat={chat} />
          ) : null}
        </LayerBox>
      ))}
      {(layers.length > 0 || blank) && hostIndex < 0 && <div className="pointer-events-none absolute left-0 top-0 h-px w-px opacity-0">{mainVideo}</div>}
      {children}
    </div>
  );
}

function TextLayer({ id, layer, frame }: { id: string; layer: TextLayerData; frame: RefObject<HTMLDivElement | null> }) {
  const ref = useRef<HTMLCanvasElement | null>(null);
  const site = useAtomValue(shapeAtom);
  const { text } = layer;
  const style = textStyleOf(layer.style);
  const { size, color, bg, align } = style;
  const shape = textShape(style, site);
  useEffect(() => {
    const canvas = ref.current;
    const scene = frame.current;
    if (!canvas || !scene) return;
    const draw = () => {
      const ctx = canvas.getContext('2d');
      const r = canvas.getBoundingClientRect();
      const fh = scene.getBoundingClientRect().height;
      if (!ctx || r.width === 0 || r.height === 0 || fh === 0) return;
      const dpr = window.devicePixelRatio || 1;
      const w = Math.round(r.width * dpr);
      const h = Math.round(r.height * dpr);
      if (canvas.width !== w) canvas.width = w;
      if (canvas.height !== h) canvas.height = h;
      ctx.clearRect(0, 0, w, h);
      paintText(ctx, { x: 0, y: 0, w, h }, { text, style: { size, color, bg, align }, shape }, fh * dpr);
    };
    draw();
    const watch = new ResizeObserver(draw);
    watch.observe(canvas);
    watch.observe(scene);
    let on = true;
    void document.fonts?.ready.then(() => on && draw());
    return () => {
      on = false;
      watch.disconnect();
    };
  }, [frame, text, size, color, bg, align, shape]);
  return <canvas ref={ref} id={id} aria-hidden data-text={text} className="block h-full w-full" />;
}

function useCanvasPaint(
  ref: RefObject<HTMLCanvasElement | null>,
  frame: RefObject<HTMLDivElement | null>,
  paint: (ctx: CanvasRenderingContext2D, box: Box, frameHeight: number) => void,
  deps: readonly unknown[],
  watch?: (redraw: () => void) => () => void
) {
  useEffect(() => {
    const canvas = ref.current;
    const scene = frame.current;
    if (!canvas || !scene) return;
    const draw = () => {
      const ctx = canvas.getContext('2d');
      const r = canvas.getBoundingClientRect();
      const fh = scene.getBoundingClientRect().height;
      if (!ctx || r.width === 0 || r.height === 0 || fh === 0) return;
      const dpr = window.devicePixelRatio || 1;
      const w = Math.round(r.width * dpr);
      const h = Math.round(r.height * dpr);
      if (canvas.width !== w) canvas.width = w;
      if (canvas.height !== h) canvas.height = h;
      ctx.clearRect(0, 0, w, h);
      paint(ctx, { x: 0, y: 0, w, h }, fh * dpr);
    };
    draw();
    const observer = new ResizeObserver(draw);
    observer.observe(canvas);
    observer.observe(scene);
    const unwatch = watch?.(draw);
    let on = true;
    void document.fonts?.ready.then(() => on && draw());
    return () => {
      on = false;
      observer.disconnect();
      unwatch?.();
    };
  }, [ref, frame, ...deps]);
}

const NO_CHAT: SceneChat = { name: '' };

function ChatLayer({ id, layer, frame, chat = NO_CHAT }: { id: string; layer: ChatLayerData; frame: RefObject<HTMLDivElement | null>; chat?: SceneChat }) {
  const ref = useRef<HTMLCanvasElement | null>(null);
  const site = useAtomValue(shapeAtom);
  const style = layer.style ?? CHAT_STYLE;
  const { size, color, bg, align } = style;
  const shape = textShape(style, site);
  const lines = useChatOverlay(chat.name, chat.owner ?? null, layer.chat);
  const faces = chatFacesOf(layer.chat);
  useCanvasPaint(
    ref,
    frame,
    (ctx, box, fh) => paintChat(ctx, box, { lines, style: { size, color, bg, align }, shape, faces }, fh, emoteImage, faceImage),
    [lines, size, color, bg, align, shape, faces],
    onEmoteImage
  );
  return <canvas ref={ref} id={id} aria-hidden data-lines={lines.length} className="block h-full w-full" />;
}

function LayerVideo({ id, streamAtom, cover, clear }: { id: string; streamAtom: Atom<MediaStream | null>; cover: boolean; clear: boolean }) {
  const ref = useRef<HTMLVideoElement | null>(null);
  return (
    <VideoFrame
      id={id}
      streamAtom={streamAtom}
      videoRef={ref}
      muted
      className={cn('h-full rounded-none border-0', cover ? 'object-cover' : 'object-contain', clear && 'bg-transparent')}
    />
  );
}

interface LayerBoxProps {
  layer: Layer;
  frame: RefObject<HTMLDivElement | null>;
  edit?: SceneEdit;
  onPick?: (slot: number) => void;
  clear?: boolean;
  children: ReactNode;
}

function LayerBox({ layer, frame, edit, onPick, clear = false, children }: LayerBoxProps) {
  const el = useRef<HTMLDivElement | null>(null);
  const stop = useRef<(() => void) | null>(null);
  const dragged = useRef(false);
  const selected = edit?.selectedId === layer.id;
  const pickable = !!onPick && isVideoLayer(layer);

  useEffect(() => () => stop.current?.(), []);

  const press = (e: ReactPointerEvent, kind: Gesture['kind'], sx = 0, sy = 0) => {
    const node = el.current;
    const rect = frame.current?.getBoundingClientRect();
    if (!edit || e.button !== 0 || stop.current || !node || !rect || rect.width === 0) return;
    edit.onSelect(layer.id);
    dragged.current = false;
    const g: Gesture = {
      kind,
      sx,
      sy,
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      box: edit.boxOf?.(layer.id) ?? { x: layer.x, y: layer.y, w: layer.w, h: layer.h },
      frame: rect,
      shift: e.shiftKey,
      moved: false
    };
    const live = !!edit.previewMove && !!edit.previewResize;
    let lastDx = 0;
    let lastDy = 0;
    let lastFree = g.shift;
    let raf = 0;
    let next: Box | null = null;
    const applyBox = (b: Box) => {
      node.style.left = pct(b.x);
      node.style.top = pct(b.y);
      node.style.width = pct(b.w);
      node.style.height = pct(b.h);
    };
    const flush = () => {
      raf = 0;
      if (next) {
        applyBox(next);
        next = null;
      }
    };
    const move = (ev: PointerEvent) => {
      if (ev.pointerId !== g.pointerId) return;
      const px = ev.clientX - g.startX;
      const py = ev.clientY - g.startY;
      if (!g.moved) {
        if (Math.hypot(px, py) < CLICK_SLOP) return;
        g.moved = true;
        if (node.isConnected) node.setPointerCapture(ev.pointerId);
      }
      const dx = px / g.frame.width;
      const dy = py / g.frame.height;
      lastDx = dx;
      lastDy = dy;
      lastFree = ev.shiftKey || g.shift;
      if (live) {
        next = g.kind === 'move' ? edit.previewMove!(layer.id, g.box, dx, dy) : edit.previewResize!(layer.id, g.box, g.sx, g.sy, dx, dy, lastFree);
        edit.onStream?.(layer.id, next);
        if (!raf) raf = requestAnimationFrame(flush);
      } else if (g.kind === 'move') edit.onMove(layer.id, g.box, dx, dy);
      else edit.onResize(layer.id, g.box, g.sx, g.sy, dx, dy, lastFree);
    };
    const end = (ev: PointerEvent) => {
      if (ev.pointerId !== g.pointerId) return;
      stop.current?.();
      if (!g.moved) return;
      if (live) {
        if (g.kind === 'move') edit.onMove(layer.id, g.box, lastDx, lastDy);
        else edit.onResize(layer.id, g.box, g.sx, g.sy, lastDx, lastDy, lastFree);
      }
      dragged.current = true;
      setTimeout(() => (dragged.current = false), 0);
    };
    stop.current = () => {
      stop.current = null;
      if (raf) cancelAnimationFrame(raf);
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', end);
      window.removeEventListener('pointercancel', end);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', end);
    window.addEventListener('pointercancel', end);
  };

  const swallowClickAfterDrag = (e: ReactMouseEvent) => {
    if (!dragged.current) return;
    dragged.current = false;
    e.preventDefault();
    e.stopPropagation();
  };

  const keys = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!edit) return;
    const arrow = ARROWS[e.key];
    if (arrow) {
      e.preventDefault();
      const step = e.shiftKey ? NUDGE * 5 : NUDGE;
      edit.onNudge(layer.id, arrow[0] * step, arrow[1] * step);
    } else if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      edit.onKey(layer.id, 'remove');
    } else if (e.key === '[' || e.key === ']') {
      e.preventDefault();
      edit.onKey(layer.id, e.key === '[' ? 'back' : 'forward');
    } else if (e.key === 'Escape') {
      e.stopPropagation();
      edit.onSelect(null);
      el.current?.blur();
    }
  };

  const name = layer.kind === 'image' ? 'picture' : layer.kind;
  const bare = layer.kind === 'avatar' || isOverlayLayer(layer);
  return (
    <div
      ref={el}
      id={`layer-${layer.id}`}
      data-kind={layer.kind}
      data-slot={isVideoLayer(layer) ? layer.slot : undefined}
      role={edit || pickable ? 'button' : undefined}
      aria-pressed={edit ? selected : undefined}
      aria-label={edit ? `${name}. drag to move, pull a corner to resize, arrow keys nudge` : pickable ? `show ${name} big` : undefined}
      tabIndex={edit ? 0 : pickable ? 0 : undefined}
      style={{ left: pct(layer.x), top: pct(layer.y), width: pct(layer.w), height: pct(layer.h) }}
      onPointerDown={edit ? (e) => press(e, 'move') : undefined}
      onClickCapture={swallowClickAfterDrag}
      onClick={
        pickable
          ? (e) => {
              e.preventDefault();
              onPick(layer.slot);
            }
          : undefined
      }
      onKeyDown={edit ? keys : pickable ? (e) => (e.key === 'Enter' || e.key === ' ') && onPick(layer.slot) : undefined}
      onFocus={edit ? () => edit.onSelect(layer.id) : undefined}
      onDragStart={(e) => e.preventDefault()}
      className={cn(
        'absolute isolate overflow-hidden outline transition-[outline-color] duration-150',
        !bare && !clear && 'bg-black',
        clear && 'data-[through]:pointer-events-none',
        edit && cn('cursor-move', GRIP),
        pickable && 'cursor-pointer hover:outline-primaryBlue',
        selected
          ? 'outline-2 -outline-offset-2 outline-primaryBlue'
          : bare && !edit
            ? 'outline-0'
            : 'outline-1 -outline-offset-1 outline-white/40 focus-visible:outline-primaryBlue'
      )}
    >
      {children}
      {edit &&
        selected &&
        CORNERS.map((c) => (
          <div
            key={c.id}
            id={`layer-${layer.id}-resize-${c.id}`}
            aria-hidden
            onPointerDown={(e) => {
              e.stopPropagation();
              press(e, 'resize', c.sx, c.sy);
            }}
            className={cn('absolute z-10 h-4 w-4 border-primaryBlue', GRIP, c.className)}
          />
        ))}
    </div>
  );
}
