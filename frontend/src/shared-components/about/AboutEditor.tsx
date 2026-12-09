import {
  RiAddLine,
  RiArrowGoBackLine,
  RiArrowGoForwardLine,
  RiBarChart2Line,
  RiCalendarLine,
  RiCheckboxBlankLine,
  RiDeleteBinLine,
  RiDoubleQuotesL,
  RiFileCopyLine,
  RiGalleryView2,
  RiGroupLine,
  RiHeading,
  RiImageLine,
  RiMusic2Line,
  RiSeparator,
  RiStackLine,
  RiText,
  RiVideoLine
} from '@remixicon/react';
import {
  type ChangeEvent,
  type DragEvent,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState
} from 'react';

import {
  type AboutBlock,
  type AboutPage,
  BLOCK_KINDS,
  BLOCKS_MAX,
  type BlockKind,
  GRID,
  blockWord,
  clampSpan,
  kindWord,
  moved,
  newId,
  placed,
  slotAt,
  slotIn,
  starterBlock,
  wireBlock
} from '@/infra/about-blocks';
import { finish, finishWord, NOT_SAVED } from '@/infra/about-finish';
import { api } from '@/infra/api';
import { uploadBusy, useUploads } from '@/infra/upload';
import { Button } from '@/shared-components/Button';
import { ConfirmDialog } from '@/shared-components/ConfirmDialog';
import { CONTROL_HEIGHT } from '@/shared-components/input';
import { DragHandle, useReorder } from '@/shared-components/Reorderable';
import { Segmented } from '@/shared-components/Segmented';
import { Tooltip } from '@/shared-components/Tooltip';
import { UploadProgress } from '@/shared-components/UploadProgress';
import { cn } from '@/utils/cn';

import { cellStyle, GridFrame, PHONE_AT, shownOn, useWidth } from './AboutGrid';
import { AboutSheet } from './AboutSheet';
import { BlockTools, TOOL, type Upload } from './BlockTools';
import { BlockView, type PageMeta } from './BlockView';
import { FormatDock } from './FormatDock';
import { PageView } from './PageView';

const KIND_ICON: Record<BlockKind, ReactNode> = {
  heading: <RiHeading size={14} aria-hidden />,
  text: <RiText size={14} aria-hidden />,
  panel: <RiStackLine size={14} aria-hidden />,
  image: <RiImageLine size={14} aria-hidden />,
  gallery: <RiGalleryView2 size={14} aria-hidden />,
  buttons: <RiCheckboxBlankLine size={14} aria-hidden />,
  socials: <RiGroupLine size={14} aria-hidden />,
  schedule: <RiCalendarLine size={14} aria-hidden />,
  clip: <RiVideoLine size={14} aria-hidden />,
  sound: <RiMusic2Line size={14} aria-hidden />,
  stats: <RiBarChart2Line size={14} aria-hidden />,
  quote: <RiDoubleQuotesL size={14} aria-hidden />,
  divider: <RiSeparator size={14} aria-hidden />
};

const DRAG_TYPE = 'application/x-about-kind';
const LABEL = 'text-[11px] font-semibold uppercase tracking-wider text-textTertiary';

type View = 'desktop' | 'phone';
type Drag = { id: string; at: number; add?: AboutBlock };
type Press = { id: string; x: number; y: number; pointer: number; live: boolean; end: (commit: boolean) => void };

const NO_GRAB = 'input, textarea, select, button, a, [contenteditable], [role=slider], [role=toolbar]';
const LONG_PRESS = 300;
const HISTORY = 50;
const COALESCE_MS = 1000;
const EDGE = 64;
const STARTERS: BlockKind[] = ['heading', 'text', 'buttons'];
const TYPING = 'input, textarea, select, [contenteditable]:not([contenteditable=false])';
const CELL = '[data-block] > [role=button]';
const POP = '[data-tool-pop]';
const AFTER_DROP = 300;

function inPop(t: EventTarget | null): boolean {
  return t instanceof Element && t.closest(POP) !== null;
}

type Mark = { key: string; at: number } | null;

function marked(key: string | undefined): Mark {
  return key === undefined ? null : { key, at: Date.now() };
}

function sameStep(last: Mark, now: Mark): boolean {
  return last !== null && now !== null && last.key === now.key && now.at - last.at < COALESCE_MS;
}

function scrollerOf(el: HTMLElement): HTMLElement | null {
  for (let at = el.parentElement; at; at = at.parentElement) {
    const y = getComputedStyle(at).overflowY;
    if ((y === 'auto' || y === 'scroll') && at.scrollHeight > at.clientHeight) return at;
  }
  return null;
}

function edgeSpeed(y: number, top: number, bottom: number): number {
  if (y < top + EDGE) return -Math.min(EDGE, top + EDGE - y) / EDGE;
  if (y > bottom - EDGE) return Math.min(EDGE, y - (bottom - EDGE)) / EDGE;
  return 0;
}

function kindOf(e: DragEvent): BlockKind | null {
  const kind = e.dataTransfer.getData(DRAG_TYPE);
  return (BLOCK_KINDS as readonly string[]).includes(kind) ? (kind as BlockKind) : null;
}

function Resize({ span, onSpan, grid, onHeld }: { span: number; onSpan: (n: number) => void; grid: () => HTMLElement | null; onHeld: (on: boolean) => void }) {
  const grab = useRef<{ x: number; span: number; col: number } | null>(null);
  const [held, setHeldState] = useState(false);
  const setHeld = (on: boolean) => {
    setHeldState(on);
    onHeld(on);
  };
  const onPointerDown = (e: PointerEvent<HTMLButtonElement>) => {
    const el = grid();
    if (!el) return;
    e.preventDefault();
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    grab.current = { x: e.clientX, span, col: el.getBoundingClientRect().width / GRID };
    setHeld(true);
  };
  const onPointerMove = (e: PointerEvent<HTMLButtonElement>) => {
    const g = grab.current;
    if (!g) return;
    const next = clampSpan(g.span + (e.clientX - g.x) / g.col);
    if (next !== span) onSpan(next);
  };
  const end = () => {
    grab.current = null;
    setHeld(false);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    const by = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
    if (!by) return;
    e.preventDefault();
    onSpan(clampSpan(span + by));
  };
  return (
    <span className="absolute -right-2 top-1/2 flex -translate-y-1/2">
      <Tooltip content={`drag to resize · ${span}/${GRID}`} at="bottom">
        <button
          id="about-resize"
          type="button"
          role="slider"
          aria-label="width"
          aria-valuemin={3}
          aria-valuemax={GRID}
          aria-valuenow={span}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={end}
          onPointerCancel={end}
          onKeyDown={onKeyDown}
          className={cn(
            "relative h-10 w-3 cursor-ew-resize touch-none rounded-control border border-primaryBlue bg-primaryBlue before:absolute before:-inset-x-2 before:-inset-y-1 before:content-['']",
            held && 'bg-textPrimary'
          )}
        />
      </Tooltip>
    </span>
  );
}

export function AboutEditor({
  name,
  start,
  meta,
  live,
  onClose
}: {
  name: string;
  start: AboutPage;
  meta: PageMeta;
  live: AboutBlock[];
  onClose: (live: AboutPage | null, draft: boolean) => void;
}) {
  const [blocks, setBlocks] = useState<AboutBlock[]>(start.blocks);
  const [sel, setSel] = useState<string | null>(start.blocks[0]?.id ?? null);
  const [view, setView] = useState<View>('desktop');
  const [preview, setPreview] = useState(false);
  const [changed, setChangedState] = useState(Boolean(start.changed));
  const changedRef = useRef(Boolean(start.changed));
  const setChanged = useCallback((next: boolean) => {
    changedRef.current = next;
    setChangedState(next);
  }, []);
  const [publishing, setPublishing] = useState(false);
  const [status, setStatus] = useState('');
  const uploads = useUploads();
  const cellUpload = (id: string) => [uploads.states[`${id}:file`], uploads.states[`${id}:bg`]].find(uploadBusy) ?? null;
  const [unsaved, setUnsavedState] = useState(false);
  const unsavedRef = useRef(false);
  const setUnsaved = useCallback((next: boolean) => {
    unsavedRef.current = next;
    setUnsavedState(next);
  }, []);
  const [asking, setAsking] = useState(false);
  const [sheet, setSheet] = useState(false);
  const [resizing, setResizing] = useState(false);
  const [typing, setTyping] = useState<'rich' | 'plain' | null>(null);
  const [quiet, setQuiet] = useState(false);
  const [steps, setSteps] = useState({ back: 0, ahead: 0 });
  const past = useRef<AboutBlock[][]>([]);
  const future = useRef<AboutBlock[][]>([]);
  const lastKey = useRef<Mark>(null);
  const focusTo = useRef<string | null>(null);
  const reveal = useRef<string | null>(null);
  const saveNow = useRef(false);
  const toTools = useRef(false);
  const dropped = useRef(0);
  const pictureFor = useRef<string | null>(null);
  const pictureInput = useRef<HTMLInputElement | null>(null);
  const [lifted, setLifted] = useState<{ block: AboutBlock; w: number; h: number } | null>(null);
  const liftAt = useRef({ x: 0, y: 0, dx: 0, dy: 0 });
  const liftEl = useRef<HTMLDivElement | null>(null);
  const published = useRef<AboutPage | null>(null);
  const [frame, setFrame] = useState<HTMLDivElement | null>(null);
  const gridRef = useRef<HTMLDivElement | null>(null);
  const width = useWidth(frame);
  const layout = width >= 900 ? 'wide' : width >= 600 ? 'mid' : 'narrow';
  const narrow = layout !== 'wide';
  const dirty = useRef(false);
  const timer = useRef<number | null>(null);
  const saving = useRef<Promise<boolean>>(Promise.resolve(true));
  const latest = useRef(blocks);
  const [drag, setDrag] = useState<Drag | null>(null);
  const dragRef = useRef<Drag | null>(null);
  const press = useRef<Press | null>(null);
  const adding = useRef<AboutBlock | null>(null);
  useLayoutEffect(() => {
    latest.current = blocks;
  }, [blocks]);

  const save = useCallback(
    (list: AboutBlock[]) => {
      const run = saving.current.then(async () => {
        try {
          const page = await api.saveAboutDraft(name, list.map(wireBlock));
          setChanged(page.changed ?? true);
          setUnsaved(false);
          setStatus('');
          return true;
        } catch {
          setUnsaved(true);
          return false;
        }
      });
      saving.current = run;
      return run;
    },
    [name, setChanged, setUnsaved]
  );

  const flush = useCallback(async () => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = null;
    let ok: boolean;
    if (dirty.current || unsavedRef.current) {
      dirty.current = false;
      ok = await save(latest.current);
    } else ok = await saving.current;
    if (!ok) throw new Error(NOT_SAVED);
  }, [save]);

  useEffect(() => {
    if (!dirty.current) return;
    if (timer.current !== null) window.clearTimeout(timer.current);
    const wait = saveNow.current ? 0 : 700;
    saveNow.current = false;
    timer.current = window.setTimeout(() => {
      timer.current = null;
      dirty.current = false;
      void save(latest.current);
    }, wait);
  }, [blocks, save]);

  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
      if (dirty.current) void save(latest.current);
    },
    [save]
  );

  const apply = (next: AboutBlock[]) => {
    latest.current = next;
    dirty.current = true;
    setChanged(true);
    setBlocks(next);
  };
  const counted = () => setSteps({ back: past.current.length, ahead: future.current.length });

  const touch = (fn: (list: AboutBlock[]) => AboutBlock[], key?: string) => {
    const prev = latest.current;
    const next = fn(prev);
    if (next === prev) return;
    const mark = marked(key);
    if (!sameStep(lastKey.current, mark)) past.current = [...past.current, prev].slice(-HISTORY);
    lastKey.current = mark;
    future.current = [];
    counted();
    apply(next);
  };

  const keepSel = (list: AboutBlock[]) => setSel((s) => (s !== null && list.some((b) => b.id === s) ? s : (list[0]?.id ?? null)));
  const step = (from: { current: AboutBlock[][] }, to: { current: AboutBlock[][] }) => {
    const next = from.current[from.current.length - 1];
    if (!next) return;
    from.current = from.current.slice(0, -1);
    to.current = [...to.current, latest.current].slice(-HISTORY);
    lastKey.current = null;
    counted();
    apply(next);
    keepSel(next);
  };
  const undo = () => step(past, future);
  const redo = () => step(future, past);
  const history = useRef({ undo, redo });
  useLayoutEffect(() => {
    history.current = { undo, redo };
  });
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
      const k = e.key.toLowerCase();
      if (k !== 'z' && k !== 'y') return;
      if (e.target instanceof Element && e.target.closest(TYPING)) return;
      e.preventDefault();
      if (k === 'y' || e.shiftKey) history.current.redo();
      else history.current.undo();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => {
    const grid = gridRef.current;
    const want = focusTo.current;
    focusTo.current = null;
    if (want !== null) {
      const el = want === '' ? document.getElementById('about-start-heading') : grid?.querySelector<HTMLElement>(`[data-block="${CSS.escape(want)}"] > [role=button]`);
      el?.focus();
    }
    const shown = reveal.current;
    reveal.current = null;
    if (shown !== null) grid?.querySelector(`[data-block="${CSS.escape(shown)}"]`)?.scrollIntoView({ block: 'nearest' });
    if (toTools.current) {
      toTools.current = false;
      document.getElementById('about-tool-layout')?.focus();
    }
  });

  const opened = useRef(false);
  useEffect(() => {
    if (width === 0 || opened.current) return;
    opened.current = true;
    const first = document.querySelector<HTMLElement>(`#about-canvas ${CELL}`) ?? document.getElementById('about-start-heading');
    first?.focus({ preventScroll: true });
  }, [width]);

  const patch = (id: string, part: Partial<AboutBlock>) =>
    touch((list) => list.map((b) => (b.id === id ? { ...b, ...part, html: undefined } : b)), `patch:${id}:${Object.keys(part).sort().join()}`);

  const add = (kind: BlockKind, after?: string, slot?: number) => {
    if (blocks.length >= BLOCKS_MAX) {
      setStatus(`${BLOCKS_MAX} blocks at most`);
      return;
    }
    const block = starterBlock(kind);
    const anchor = after ?? sel;
    touch((list) => {
      const at = anchor ? list.findIndex((b) => b.id === anchor) : -1;
      const next = [...list];
      next.splice(slot ?? (at < 0 ? next.length : at + 1), 0, block);
      return next;
    });
    setSel(block.id);
    reveal.current = block.id;
  };
  const move = (id: string, to: number) =>
    touch((list) =>
      moved(
        list,
        list.findIndex((b) => b.id === id),
        to
      )
    );
  const copy = (id: string) => {
    const src = blocks.find((b) => b.id === id);
    if (!src || blocks.length >= BLOCKS_MAX) return;
    const twin = { ...src, id: newId(), items: src.items.map((i) => ({ ...i })) };
    touch((list) => {
      const next = [...list];
      next.splice(list.findIndex((b) => b.id === id) + 1, 0, twin);
      return next;
    });
    setSel(twin.id);
    reveal.current = twin.id;
  };
  const remove = (id: string) => {
    const at = blocks.findIndex((b) => b.id === id);
    const next = blocks[at + 1]?.id ?? blocks[at - 1]?.id ?? null;
    touch((list) => list.filter((b) => b.id !== id));
    setSel(next);
    focusTo.current = next ?? '';
  };
  const discard = () => {
    saveNow.current = true;
    touch(() => live.map((b) => ({ ...b, items: b.items.map((i) => ({ ...i })) })));
    keepSel(live);
  };
  const retry = () => {
    void flush().catch(() => undefined);
  };

  const done = async () => {
    if (publishing || unsaved) return;
    setPublishing(true);
    const out = await finish({
      flush,
      changed: () => changedRef.current,
      publish: async () => {
        const page = await api.publishAbout(name);
        published.current = page;
        return page;
      },
      live: published.current
    });
    if (out.close) {
      onClose(out.live, false);
      return;
    }
    setPublishing(false);
    setStatus(out.status);
  };
  const upload: Upload = async (kind, file, key) => {
    if (kind !== 'image' || !key) return (await api.saveAboutFile(name, kind, file)).id;
    const saved = await uploads.run(key, file, (onProgress) => api.saveAboutFile(name, kind, file, onProgress));
    return saved ? saved.id : null;
  };
  const pickPicture = (id: string) => {
    setSel(id);
    pictureFor.current = id;
    pictureInput.current?.click();
  };
  const onPicture = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    const id = pictureFor.current;
    pictureFor.current = null;
    if (!file || id === null) return;
    const saved = await upload('image', file, `${id}:file`);
    if (saved !== null) patch(id, { file: saved });
  };

  const reorder = useReorder({ keys: blocks.map((b) => b.id), name: (id) => blockWord(blocks.find((b) => b.id === id) ?? starterBlock('text')), onMove: move });
  const small = width > 0 && width < PHONE_AT;
  const phone = view === 'phone' || small;

  const show = (next: Drag | null) => {
    dragRef.current = next;
    setDrag(next);
  };

  const slotFor = (x: number, y: number, id: string): number | undefined => {
    const now = dragRef.current?.at;
    const grid = gridRef.current;
    if (!grid) return now;
    const cells = [...grid.querySelectorAll<HTMLElement>('[data-block]')];
    const ghost = cells.find((c) => c.dataset.block === id);
    if (ghost && now !== undefined) {
      const r = ghost.getBoundingClientRect();
      if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return now;
    }
    const others = cells.filter((c) => c.dataset.block !== id);
    const rest = latest.current.filter((b) => b.id !== id).map((b) => b.id);
    return slotIn(
      rest,
      others.map((c) => c.dataset.block ?? ''),
      slotAt(
        others.map((c) => c.getBoundingClientRect()),
        x,
        y
      )
    );
  };

  const grab = (e: PointerEvent<HTMLDivElement>, id: string) => {
    if (press.current || adding.current) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (e.target instanceof Element && e.target.closest(NO_GRAB)) return;
    const grid = gridRef.current;
    if (!grid) return;
    const touchy = e.pointerType === 'touch';
    let timer: number | null = null;
    let frame = 0;
    const lift = () => {
      if (press.current !== p) return;
      p.live = true;
      try {
        grid.setPointerCapture(p.pointer);
      } catch {
        return;
      }
      const block = latest.current.find((b) => b.id === id);
      const cell = grid.querySelector<HTMLElement>(`[data-block="${CSS.escape(id)}"]`);
      if (block && cell) {
        const r = cell.getBoundingClientRect();
        liftAt.current = { x: p.x, y: p.y, dx: p.x - r.left, dy: p.y - r.top };
        setLifted({ block, w: r.width, h: r.height });
      }
      show({ id, at: latest.current.findIndex((b) => b.id === id) });
      const scroller = scrollerOf(grid);
      const tick = () => {
        if (press.current !== p || !p.live) return;
        const box = scroller?.getBoundingClientRect();
        const speed = edgeSpeed(liftAt.current.y, Math.max(0, box?.top ?? 0), Math.min(window.innerHeight, box?.bottom ?? window.innerHeight));
        if (speed !== 0) {
          if (scroller) scroller.scrollBy(0, speed * 18);
          else window.scrollBy(0, speed * 18);
          const at = slotFor(liftAt.current.x, liftAt.current.y, id);
          if (at !== undefined && at !== dragRef.current?.at) show({ id, at });
        }
        frame = window.requestAnimationFrame(tick);
      };
      frame = window.requestAnimationFrame(tick);
    };
    const onMove = (ev: globalThis.PointerEvent) => {
      if (ev.pointerId !== p.pointer) return;
      if (!p.live) {
        const far = Math.hypot(ev.clientX - p.x, ev.clientY - p.y);
        if (touchy) {
          if (far > 8) end(false);
          return;
        }
        if (far < 4) return;
        lift();
      }
      liftAt.current = { ...liftAt.current, x: ev.clientX, y: ev.clientY };
      place();
      const at = slotFor(ev.clientX, ev.clientY, id);
      if (at !== undefined && at !== dragRef.current?.at) show({ id, at });
    };
    const onUp = (ev: globalThis.PointerEvent) => {
      if (ev.pointerId === p.pointer) end(p.live && ev.type === 'pointerup');
    };
    const onKey = (ev: globalThis.KeyboardEvent) => {
      if (ev.key !== 'Escape') return;
      ev.preventDefault();
      ev.stopPropagation();
      end(false);
    };
    const onTouch = (ev: TouchEvent) => {
      if (p.live) ev.preventDefault();
    };
    const end = (commit: boolean) => {
      if (press.current !== p) return;
      press.current = null;
      if (p.live) dropped.current = Date.now();
      if (timer !== null) window.clearTimeout(timer);
      window.cancelAnimationFrame(frame);
      setLifted(null);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('touchmove', onTouch);
      if (grid.hasPointerCapture(p.pointer)) grid.releasePointerCapture(p.pointer);
      const d = dragRef.current;
      show(null);
      if (!commit || !d) return;
      if (latest.current.findIndex((b) => b.id === d.id) !== d.at) move(d.id, d.at);
      setSel(d.id);
    };
    const p: Press = { id, x: e.clientX, y: e.clientY, pointer: e.pointerId, live: false, end };
    press.current = p;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('touchmove', onTouch, { passive: false });
    if (touchy) timer = window.setTimeout(lift, LONG_PRESS);
  };

  const place = () => {
    const el = liftEl.current;
    if (!el) return;
    const a = liftAt.current;
    el.style.transform = `translate(${a.x - a.dx}px, ${a.y - a.dy}px)`;
  };
  const liftRef = (el: HTMLDivElement | null) => {
    liftEl.current = el;
    if (!el) return;
    if (!el.matches(':popover-open')) {
      try {
        el.showPopover();
      } catch {
        return;
      }
    }
    place();
  };

  const dropZone = {
    onDragEnter: (e: DragEvent) => {
      if (adding.current && e.dataTransfer.types.includes(DRAG_TYPE)) e.preventDefault();
    },
    onDragOver: (e: DragEvent) => {
      const ghost = adding.current;
      if (!ghost || !e.dataTransfer.types.includes(DRAG_TYPE)) return;
      e.preventDefault();
      const at = slotFor(e.clientX, e.clientY, ghost.id) ?? blocks.length;
      if (at !== dragRef.current?.at || !dragRef.current?.add) show({ id: ghost.id, at, add: ghost });
    },
    onDragLeave: (e: DragEvent) => {
      const r = e.currentTarget.getBoundingClientRect();
      if (e.clientX <= r.left || e.clientX >= r.right || e.clientY <= r.top || e.clientY >= r.bottom) show(null);
    },
    onDrop: (e: DragEvent) => {
      const kind = kindOf(e);
      if (!kind) return;
      e.preventDefault();
      const at = dragRef.current?.add ? dragRef.current.at : blocks.length;
      adding.current = null;
      show(null);
      add(kind, undefined, at);
    }
  };
  const shown = drag ? placed(blocks, drag.id, drag.at, drag.add) : blocks;

  const palette = small ? (
    <Button id="about-add" size="sm" variant="outline" className="h-11 w-full gap-1.5" aria-haspopup="dialog" onClick={() => setSheet(true)}>
      <RiAddLine size={16} aria-hidden />
      add
    </Button>
  ) : (
    <div className="flex flex-col gap-1.5">
      <span className={LABEL}>add</span>
      <div className={cn('flex gap-1', narrow ? 'flex-wrap' : 'flex-col')}>
        {BLOCK_KINDS.map((kind) => (
          <Button
            key={kind}
            id={`about-add-${kind}`}
            size="sm"
            draggable
            onDragStart={(e) => {
              e.dataTransfer.setData(DRAG_TYPE, kind);
              e.dataTransfer.effectAllowed = 'copy';
              adding.current = starterBlock(kind);
            }}
            onDragEnd={() => {
              adding.current = null;
              if (dragRef.current?.add) show(null);
            }}
            onClick={() => add(kind)}
            className={cn(CONTROL_HEIGHT, 'justify-start gap-2 px-2 py-0 text-xs font-normal')}
          >
            <span className="text-textTertiary">{KIND_ICON[kind]}</span>
            {kindWord(kind)}
          </Button>
        ))}
      </div>
    </div>
  );

  const layers = blocks.length > 0 && (
    <div className="flex flex-col gap-1.5">
      <span className={LABEL}>blocks</span>
      <ul {...reorder.list} id="about-layers" className="m-0 flex list-none flex-col gap-0.5 p-0">
        {reorder.order.map((id) => {
          const b = blocks.find((x) => x.id === id);
          if (!b) return null;
          return (
            <li
              key={id}
              {...reorder.item(id)}
              className={cn('flex min-w-0 items-center gap-1 rounded-control border px-1', id === sel ? 'border-primaryBlue bg-primaryBlue/10' : 'border-transparent')}
            >
              <DragHandle {...reorder.handle(id)} />
              <button
                type="button"
                id={`about-layer-${id}`}
                onClick={() => setSel(id)}
                className="flex min-w-0 flex-1 items-center gap-1.5 py-1 text-left text-xs text-textSecondary hover:text-textPrimary"
              >
                <span className="shrink-0 text-textTertiary">{KIND_ICON[b.kind]}</span>
                <span className="min-w-0 truncate">{blockWord(b)}</span>
              </button>
            </li>
          );
        })}
      </ul>
      {reorder.status}
    </div>
  );

  useEffect(() => {
    if (!quiet) return;
    const wake = () => setQuiet(false);
    window.addEventListener('pointermove', wake);
    return () => window.removeEventListener('pointermove', wake);
  }, [quiet]);
  const cellOf = (id: string) => gridRef.current?.querySelector<HTMLElement>(`[data-block="${CSS.escape(id)}"] > [role=button]`);
  const stopTyping = () => {
    const at = document.activeElement;
    if (at instanceof HTMLElement) at.blur();
    setTyping(null);
    setQuiet(false);
    if (sel) cellOf(sel)?.focus({ preventScroll: true });
  };

  const cells = () => [...(gridRef.current?.querySelectorAll<HTMLElement>(CELL) ?? [])];
  const focusBy = (from: HTMLElement, by: number) => {
    const all = cells();
    all[all.indexOf(from) + by]?.focus();
  };
  const openTools = (id: string) => {
    setSel(id);
    toTools.current = true;
  };

  const canvas = (
    <div className={cn(phone && 'mx-auto w-[390px] max-w-full rounded-panel border border-primaryStroke bg-background p-2')}>
      <div
        ref={gridRef}
        id="about-canvas"
        className={cn('relative', blocks.length === 0 && 'min-h-40', drag && !drag.add && 'cursor-grabbing [&_*]:cursor-grabbing')}
        onFocusCapture={(e) => {
          const t = e.target;
          if (!(t instanceof HTMLElement) || !t.matches(TYPING) || inPop(t)) return;
          setTyping(t.closest('[data-rich]') ? 'rich' : 'plain');
        }}
        onBlurCapture={(e) => {
          if (inPop(e.target)) return;
          const to = e.relatedTarget;
          if (to instanceof Element && (to.closest('#about-dock') || (to.matches(TYPING) && !inPop(to)))) return;
          setTyping(null);
          setQuiet(false);
        }}
        onKeyDownCapture={(e) => {
          if (inPop(e.target)) return;
          if (!quiet && e.target instanceof Element && e.target.matches(TYPING) && e.key !== 'Escape') setQuiet(true);
        }}
        {...dropZone}
      >
        {!phone && (drag || resizing) && (
          <div aria-hidden id="about-stripes" className="pointer-events-none absolute inset-0 grid grid-cols-12 gap-2">
            {Array.from({ length: GRID }, (_, i) => (
              <span key={i} className="rounded-control bg-primaryBlue/[0.04]" />
            ))}
          </div>
        )}
        {shown.length === 0 ? (
          <div
            id="about-empty"
            className={cn(
              'flex min-h-40 flex-col items-center justify-center gap-3 rounded-card border border-dashed p-3 transition-colors',
              drag?.add ? 'border-primaryBlue' : 'border-secondaryStroke'
            )}
          >
            <p className="text-sm text-textSecondary">drop a block here</p>
            <div className="flex flex-wrap justify-center gap-2">
              {STARTERS.map((kind) => (
                <Button key={kind} id={`about-start-${kind}`} size="sm" className="gap-1.5" onClick={() => add(kind)}>
                  <span className="text-textTertiary">{KIND_ICON[kind]}</span>
                  {kindWord(kind)}
                </Button>
              ))}
            </div>
          </div>
        ) : (
          <GridFrame phone={phone}>
            {shown.map((b) => {
              if (!shownOn(b, phone)) return null;
              const ghost = drag?.id === b.id;
              const on = b.id === sel && !ghost;
              const picture = b.kind === 'image';
              const tools = on && (!quiet || phone);
              const stacked = tools && phone;
              return (
                <div
                  key={b.id}
                  data-block={b.id}
                  data-kind={b.kind}
                  data-ghost={ghost || undefined}
                  style={cellStyle(b, phone)}
                  className={cn('relative min-w-0', ghost && 'opacity-50', stacked && 'flex flex-col gap-1')}
                >
                  <div
                    role="button"
                    tabIndex={0}
                    aria-label={picture ? (b.file === 0 ? 'add picture' : 'replace picture') : `select ${blockWord(b)}`}
                    aria-pressed={on}
                    aria-keyshortcuts="e"
                    onPointerDown={(e) => grab(e, b.id)}
                    onContextMenu={(e) => {
                      if (press.current) e.preventDefault();
                    }}
                    onClick={(e) => {
                      setSel(b.id);
                      if (!picture || Date.now() - dropped.current < AFTER_DROP) return;
                      if (e.target instanceof Element && e.target.closest(TYPING)) return;
                      pickPicture(b.id);
                    }}
                    onKeyDown={(e) => {
                      if (e.target !== e.currentTarget) {
                        if (e.key === 'Escape' && e.target instanceof Element && e.target.matches(TYPING)) {
                          e.preventDefault();
                          setQuiet(false);
                          e.currentTarget.focus();
                        }
                        return;
                      }
                      if (e.key === 'Escape' && on) {
                        e.preventDefault();
                        setSel(null);
                        return;
                      }
                      const by = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
                      if (by) {
                        e.preventDefault();
                        focusBy(e.currentTarget, by);
                        return;
                      }
                      if (picture && (e.key === 'Enter' || e.key === ' ')) {
                        e.preventDefault();
                        pickPicture(b.id);
                        return;
                      }
                      if (e.key === 'e' || ((e.key === 'Enter' || e.key === ' ') && on)) {
                        e.preventDefault();
                        openTools(b.id);
                        return;
                      }
                      if (e.key !== 'Enter' && e.key !== ' ') return;
                      e.preventDefault();
                      setSel(b.id);
                    }}
                    className={cn(
                      'select-none rounded-card outline-offset-2 [-webkit-touch-callout:none] focus-visible:outline focus-visible:outline-1 focus-visible:outline-primaryBlue',
                      stacked ? 'min-h-0 flex-1' : 'h-full',
                      picture ? 'cursor-pointer' : 'cursor-grab',
                      ghost
                        ? 'cursor-grabbing outline-dashed outline-1 outline-primaryBlue'
                        : on
                          ? 'outline outline-2 outline-primaryBlue'
                          : 'hover:outline hover:outline-1 hover:outline-secondaryStroke'
                    )}
                  >
                    <div className="pointer-events-none h-full">
                      <UploadProgress kind="bucket" state={cellUpload(b.id)} className="h-full">
                        <BlockView
                          b={b}
                          name={name}
                          meta={meta}
                          phone={phone}
                          edit
                          ink={{ id: `about-ink-${b.id}`, on, editable: !small || on, bar: !small, onPatch: (part) => patch(b.id, part) }}
                        />
                      </UploadProgress>
                    </div>
                  </div>
                  {tools && (
                    <>
                      <div
                        role="toolbar"
                        aria-label="block"
                        className={cn('flex flex-wrap justify-end gap-1', stacked ? 'order-first' : 'pointer-events-none absolute inset-x-2 top-2')}
                      >
                        <BlockTools block={b} name={name} onPatch={(part) => patch(b.id, part)} upload={upload} uploads={uploads.states} />
                        <Tooltip content="copy">
                          <button id="about-copy" type="button" aria-label="copy" onClick={() => copy(b.id)} className={cn(TOOL, 'pointer-events-auto')}>
                            <RiFileCopyLine size={14} aria-hidden />
                          </button>
                        </Tooltip>
                        <Tooltip content="delete">
                          <button
                            id="about-delete"
                            type="button"
                            aria-label="delete"
                            onClick={() => remove(b.id)}
                            className={cn(TOOL, 'pointer-events-auto rounded-control text-decrease hover:border-decrease hover:text-decrease')}
                          >
                            <RiDeleteBinLine size={14} aria-hidden />
                          </button>
                        </Tooltip>
                      </div>
                      {!phone && <Resize span={b.span} onSpan={(span) => patch(b.id, { span })} grid={() => gridRef.current} onHeld={setResizing} />}
                    </>
                  )}
                </div>
              );
            })}
            {blocks.length < BLOCKS_MAX && !small && (
              <div
                id="about-drop"
                aria-hidden
                style={{ gridColumn: phone ? 'span 2 / span 2' : 'span 3 / span 3' }}
                className={cn(
                  'flex min-h-10 items-center justify-center gap-1 rounded-card border border-dashed text-xs text-textTertiary transition-colors',
                  drag?.add ? 'border-primaryBlue text-textPrimary' : 'border-secondaryStroke'
                )}
              >
                + drop here
              </div>
            )}
          </GridFrame>
        )}
      </div>
    </div>
  );

  const publishWord = publishing ? 'publishing…' : finishWord(changed);

  return (
    <div ref={setFrame} id="about-editor" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        {!small && (
          <Segmented
            id="about-view"
            label="preview size"
            value={view}
            options={[
              { value: 'desktop', label: 'desktop' },
              { value: 'phone', label: 'phone' }
            ]}
            onChange={setView}
            className="[&_[aria-checked=true]]:text-primaryBlue"
          />
        )}
        <div className="flex gap-1">
          <Tooltip content="undo">
            <button id="about-undo" type="button" aria-label="undo" aria-keyshortcuts="Control+Z Meta+Z" disabled={steps.back === 0} onClick={undo} className={TOOL}>
              <RiArrowGoBackLine size={14} aria-hidden />
            </button>
          </Tooltip>
          <Tooltip content="redo">
            <button
              id="about-redo"
              type="button"
              aria-label="redo"
              aria-keyshortcuts="Control+Shift+Z Meta+Shift+Z"
              disabled={steps.ahead === 0}
              onClick={redo}
              className={TOOL}
            >
              <RiArrowGoForwardLine size={14} aria-hidden />
            </button>
          </Tooltip>
        </div>
        <span role="status" className="ml-auto flex min-w-0 items-center gap-2 text-xs text-textTertiary">
          <span className="min-w-0 truncate">{unsaved ? NOT_SAVED : status || (changed ? 'not published yet' : '')}</span>
          {unsaved && (
            <Button id="about-retry-save" size="sm" className="px-2.5 py-1 text-xs max-md:min-h-0" onClick={retry}>
              retry
            </Button>
          )}
        </span>
        <Button id="about-preview" size="sm" className="px-2.5 py-1 text-xs max-md:min-h-0" aria-pressed={preview} onClick={() => setPreview((p) => !p)}>
          {preview ? 'edit' : 'preview'}
        </Button>
        {changed && (
          <Button
            id="about-discard"
            size="sm"
            variant="outline-danger"
            className="px-2.5 py-1 text-xs max-md:min-h-0"
            disabled={publishing}
            onClick={() => setAsking(true)}
          >
            discard
          </Button>
        )}
        <Button
          id="about-done"
          size="sm"
          variant="primary"
          className="px-2.5 py-1 text-xs max-md:min-h-0"
          disabled={publishing || unsaved}
          aria-busy={publishing}
          onClick={() => void done()}
        >
          {publishWord}
        </Button>
      </div>
      {preview ? (
        <div id="about-preview-page" className={cn(phone && 'mx-auto w-[390px] max-w-full rounded-panel border border-primaryStroke bg-background p-2')}>
          <PageView blocks={blocks} meta={meta} name={name} phone={phone} />
        </div>
      ) : layout === 'narrow' ? (
        <div className="flex flex-col gap-3">
          {palette}
          {canvas}
          {layers}
        </div>
      ) : layout === 'mid' ? (
        <div className="flex flex-col gap-3">
          {palette}
          <div className="grid grid-cols-[minmax(0,1fr)_15rem] items-start gap-3">
            {canvas}
            {layers}
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-[8rem_minmax(0,1fr)] items-start gap-3">
          <div className="flex flex-col gap-3">
            {palette}
            {layers}
          </div>
          {canvas}
        </div>
      )}
      {lifted && (
        <div
          ref={liftRef}
          popover="manual"
          aria-hidden
          id="about-lifted"
          style={{ width: lifted.w, height: lifted.h }}
          className="pointer-events-none fixed inset-auto left-0 top-0 m-0 overflow-hidden rounded-card border border-primaryBlue bg-background p-0 opacity-80"
        >
          <BlockView b={lifted.block} name={name} meta={meta} phone={phone} edit />
        </div>
      )}
      {small && typing && !sheet && <FormatDock rich={typing === 'rich'} onDone={stopTyping} />}
      {small && sheet && (
        <AboutSheet id="about-add-sheet" label="add" onClose={() => setSheet(false)}>
          <div className="grid grid-cols-3 gap-2 pb-2">
            {BLOCK_KINDS.map((kind) => (
              <Button
                key={kind}
                id={`about-pick-${kind}`}
                size="sm"
                className="h-16 flex-col gap-1 px-1 text-xs font-normal"
                onClick={() => {
                  add(kind);
                  setSheet(false);
                }}
              >
                <span className="text-textTertiary">{KIND_ICON[kind]}</span>
                {kindWord(kind)}
              </Button>
            ))}
          </div>
        </AboutSheet>
      )}
      {asking && (
        <ConfirmDialog
          id="about-discard-confirm"
          title="discard changes?"
          yes="discard"
          no="keep"
          onYes={() => {
            setAsking(false);
            discard();
          }}
          onNo={() => setAsking(false)}
        />
      )}
      <input ref={pictureInput} id="about-picture-file" type="file" accept="image/*" className="hidden" onChange={(e) => void onPicture(e)} />
    </div>
  );
}
