import { RiAddLine, RiArrowGoBackLine, RiArrowGoForwardLine, RiMore2Fill, RiZoomInLine, RiZoomOutLine } from '@remixicon/react';
import {
  type ChangeEvent,
  type CSSProperties,
  type DragEvent,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from 'react';
import { createPortal, flushSync } from 'react-dom';

import {
  type AboutBlock,
  type AboutPage,
  ADD_KINDS,
  PICK_COLS,
  PICK_GRID,
  RETIRED_KINDS,
  BLOCKS_MAX,
  type BlockKind,
  GRID_PRESETS,
  type GridPreset,
  type Rect,
  biggest,
  blockWord,
  cellAtPoint,
  cellPx,
  colsOf,
  editRows,
  firstEmpty,
  fits,
  fitsIn,
  freeRun,
  freeSpot,
  fileSrc,
  gapFor,
  isVideo,
  gridded,
  hMax,
  kindWord,
  type Occupancy,
  newId,
  occupancy,
  occupant,
  pcolsOf,
  PHONE_PRESETS,
  readingOrder,
  rectOf,
  rescaled,
  rowsMax,
  rowsMin,
  starterBlock,
  startRows,
  unitPx,
  usedRows,
  wireBlock
} from '@/infra/about-blocks';
import { finish, finishWord, NOT_SAVED } from '@/infra/about-finish';
import { api } from '@/infra/api';
import { carriesMedia, isFileDrag, isVideoFile, mediaFiles } from '@/infra/file-drop';
import { isHeic } from '@/infra/heic';
import { cropPicture } from '@/infra/atoms/crop-atoms';
import { ABOUT_PICTURE_MAX, fitPicture, type PictureSpec } from '@/infra/picture';
import { uploadBusy, useUploads } from '@/infra/upload';
import { Button } from '@/shared-components/Button';
import { MenuButton, type MenuItem } from '@/shared-components/MenuButton';
import { ConfirmDialog } from '@/shared-components/ConfirmDialog';
import { Tooltip } from '@/shared-components/Tooltip';
import { cn } from '@/utils/cn';

import { GridFrame, PHONE_AT, shownOn, useWidth } from './AboutGrid';
import { useAboutBar } from './AboutBar';
import { AboutSettings } from './AboutSettings';
import { AboutSheet } from './AboutSheet';
import { BlockDock } from './BlockDock';
import { BlockModal } from './BlockModal';
import { TOOL, type Upload } from './BlockTools';
import { BlockView, type PageMeta } from './BlockView';
import { type CellHandlers, EditorCell } from './EditorCell';
import { tapOpens } from './gesture';
import { buzz, CellCursor, CellPicker, drawFoot, drawHoverKnock, drawKnock, Footprint, geoOf, HoverMark, KIND_ICON, MarkerLayer } from './GridParts';
import { PageView } from './PageView';

type View = 'desktop' | 'phone';
type Moving = { id: string; rect: Rect; bad: boolean; keys: boolean };
type Press = { id: string; x: number; y: number; pointer: number; live: boolean; end: (commit: boolean) => void };
type Pick = { col: number; row: number; rect: Rect | null };
type Paint = { rect: Rect; bad: boolean };
type Snap = { blocks: AboutBlock[]; cols: number; pcols?: number };

const NO_GRAB = 'input, textarea, select, button, a, [contenteditable], [role=slider], [role=toolbar]';
const LONG_PRESS = 300;
const DRAW_HOLD = 150;
const CROP_LONG = 1600;
const NO_GRAB_SOLE = 'input, textarea, select, button, a, [role=slider], [role=toolbar]';
const TOUCH_CELL = 28;
const DESIGN_WIDTH = 800;
const HISTORY = 50;
const COALESCE_MS = 1000;
const EDGE = 64;
const TYPING = 'input, textarea, select, [contenteditable]:not([contenteditable=false])';
const CELL = '[data-block] > [role=button]';
const ARROWS: Record<string, [number, number]> = { ArrowRight: [1, 0], ArrowLeft: [-1, 0], ArrowDown: [0, 1], ArrowUp: [0, -1] };

function clamp(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, n));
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
  live: Snap;
  onClose: (live: AboutPage | null, draft: boolean) => void;
}) {
  const [cols, setCols] = useState(() => colsOf(start.cols));
  const [pcols, setPcols] = useState(() => pcolsOf(start.pcols));
  const [blocks, setBlocks] = useState<AboutBlock[]>(() => gridded(start.blocks, colsOf(start.cols)));
  const [sel, setSel] = useState<string | null>(() => readingOrder(gridded(start.blocks, colsOf(start.cols)))[0]?.id ?? null);
  const [view, setView] = useState<View>('desktop');
  const [zoom, setZoom] = useState(false);
  const zoomRef = useRef(1);
  const [preview, setPreview] = useState(false);
  const bar = useAboutBar();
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
  const [steps, setSteps] = useState({ back: 0, ahead: 0 });
  const past = useRef<Snap[]>([]);
  const future = useRef<Snap[]>([]);
  const lastKey = useRef<Mark>(null);
  const switches = useRef(0);
  const focusTo = useRef<string | null>(null);
  const reveal = useRef<string | null>(null);
  const saveNow = useRef(false);
  const pictureFor = useRef<string | null>(null);
  const pictureInput = useRef<HTMLInputElement | null>(null);
  const [dropOn, setDropOn] = useState<string | null>(null);
  const [lifted, setLifted] = useState<{ block: AboutBlock; w: number; h: number } | null>(null);
  const liftAt = useRef({ x: 0, y: 0, dx: 0, dy: 0 });
  const liftEl = useRef<HTMLDivElement | null>(null);
  const published = useRef<AboutPage | null>(null);
  const [frame, setFrame] = useState<HTMLDivElement | null>(null);
  const gridRef = useRef<HTMLDivElement | null>(null);
  const [gridEl, setGridEl] = useState<HTMLDivElement | null>(null);
  const setGrid = useCallback((el: HTMLDivElement | null) => {
    gridRef.current = el;
    setGridEl(el);
  }, []);
  const width = useWidth(frame);
  const gridWidth = useWidth(gridEl);
  const svgRef = useRef<HTMLDivElement | null>(null);
  const footRef = useRef<HTMLDivElement | null>(null);
  const hoverRef = useRef<HTMLDivElement | null>(null);
  const cursorRef = useRef<HTMLButtonElement | null>(null);
  const occCache = useRef<{ list: AboutBlock[]; cols: number; occ: Occupancy } | null>(null);
  const [dragReach, setDragReach] = useState(0);
  const [cursorOn, setCursorOn] = useState(false);
  const dirty = useRef(false);
  const timer = useRef<number | null>(null);
  const saving = useRef<Promise<boolean>>(Promise.resolve(true));
  const latest = useRef(blocks);
  const latestCols = useRef(cols);
  const latestPcols = useRef(pcols);
  const [moving, setMovingState] = useState<Moving | null>(null);
  const movingRef = useRef<Moving | null>(null);
  const setMoving = useCallback((m: Moving | null) => {
    movingRef.current = m;
    setMovingState(m);
  }, []);
  const press = useRef<Press | null>(null);
  const stray = useRef(Number.NEGATIVE_INFINITY);
  const dragged = useRef(Number.NEGATIVE_INFINITY);
  const [modal, setModal] = useState<string | null>(null);
  const modalCell = useCallback(() => (modal ? (gridRef.current?.querySelector<HTMLElement>(`[data-block="${CSS.escape(modal)}"]`) ?? null) : null), [modal]);
  const [pick, setPick] = useState<Pick | null>(null);
  const [pickKind, setPickKind] = useState<BlockKind | null>(null);
  const [paint, setPaint] = useState<Paint | null>(null);
  const [home, setHome] = useState<string | null>(null);
  const [say, setSay] = useState('');
  const [pill, setPill] = useState<{ id: string; on: boolean } | null>(null);
  const pillTimer = useRef<number | null>(null);
  const [landed, setLanded] = useState<string | null>(null);
  const [born, setBorn] = useState<string | null>(null);
  useLayoutEffect(() => {
    latest.current = blocks;
    latestCols.current = cols;
    latestPcols.current = pcols;
  }, [blocks, cols, pcols]);
  const occOf = (list: AboutBlock[] = latest.current, at: number = latestCols.current): Occupancy => {
    const c = occCache.current;
    if (c && c.list === list && c.cols === at) return c.occ;
    const occ = occupancy(list, at);
    occCache.current = { list, cols: at, occ };
    return occ;
  };

  const save = useCallback(
    (list: AboutBlock[], at: number) => {
      const run = saving.current.then(async () => {
        try {
          const page = await api.saveAboutDraft(name, list.map(wireBlock), at, latestPcols.current);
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
      ok = await save(latest.current, latestCols.current);
    } else ok = await saving.current;
    if (!ok) throw new Error(NOT_SAVED);
  }, [save]);

  useEffect(() => {
    if (dropOn === null) return;
    const reset = () => setDropOn(null);
    window.addEventListener('drop', reset);
    window.addEventListener('dragend', reset);
    return () => {
      window.removeEventListener('drop', reset);
      window.removeEventListener('dragend', reset);
    };
  }, [dropOn]);

  useEffect(() => {
    if (!dirty.current) return;
    if (timer.current !== null) window.clearTimeout(timer.current);
    const wait = saveNow.current ? 0 : 700;
    saveNow.current = false;
    timer.current = window.setTimeout(() => {
      timer.current = null;
      dirty.current = false;
      void save(latest.current, latestCols.current);
    }, wait);
  }, [blocks, cols, pcols, save]);

  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
      if (dirty.current) void save(latest.current, latestCols.current);
    },
    [save]
  );

  const apply = (next: AboutBlock[], nextCols = latestCols.current, nextPcols = latestPcols.current) => {
    latest.current = next;
    latestCols.current = nextCols;
    latestPcols.current = nextPcols;
    dirty.current = true;
    setChanged(true);
    setBlocks(next);
    setCols(nextCols);
    setPcols(nextPcols);
  };
  const counted = () => setSteps({ back: past.current.length, ahead: future.current.length });
  const snap = (): Snap => ({ blocks: latest.current, cols: latestCols.current, pcols: latestPcols.current });

  const record = (key?: string) => {
    const mark = marked(key);
    if (!sameStep(lastKey.current, mark)) past.current = [...past.current, snap()].slice(-HISTORY);
    lastKey.current = mark;
    future.current = [];
    counted();
  };

  const touch = (fn: (list: AboutBlock[]) => AboutBlock[], key?: string) => {
    const prev = latest.current;
    const next = fn(prev);
    if (next === prev) return;
    record(key);
    apply(next);
  };

  const keepSel = (list: AboutBlock[]) => setSel((s) => (s !== null && list.some((b) => b.id === s) ? s : (list[0]?.id ?? null)));
  const step = (from: { current: Snap[] }, to: { current: Snap[] }) => {
    const next = from.current[from.current.length - 1];
    if (!next) return;
    from.current = from.current.slice(0, -1);
    to.current = [...to.current, snap()].slice(-HISTORY);
    lastKey.current = null;
    counted();
    apply(next.blocks, next.cols, pcolsOf(next.pcols));
    keepSel(next.blocks);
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
      const el =
        want === ''
          ? (grid?.querySelector<HTMLElement>('[data-cell]') ?? document.getElementById('about-add'))
          : grid?.querySelector<HTMLElement>(`[data-block="${CSS.escape(want)}"] > [role=button]`);
      el?.focus();
    }
    const shown = reveal.current;
    reveal.current = null;
    if (shown !== null) grid?.querySelector(`[data-block="${CSS.escape(shown)}"]`)?.scrollIntoView({ block: 'nearest' });
  });

  const opened = useRef(false);
  useEffect(() => {
    if (width === 0 || opened.current) return;
    opened.current = true;
    const first = document.querySelector<HTMLElement>(`#about-canvas ${CELL}`) ?? document.querySelector<HTMLElement>('#about-canvas [data-cell]');
    first?.focus({ preventScroll: true });
  }, [width]);

  const patch = (id: string, part: Partial<AboutBlock>) =>
    touch((list) => list.map((b) => (b.id === id ? { ...b, ...part, html: undefined } : b)), `patch:${id}:${Object.keys(part).sort().join()}`);

  const addAt = (kind: BlockKind, rect: Rect): AboutBlock | null => {
    if (latest.current.length >= BLOCKS_MAX) {
      setStatus(`${BLOCKS_MAX} blocks at most`);
      return null;
    }
    if (!fits(latest.current, rect, latestCols.current)) return null;
    const block = { ...starterBlock(kind, latestCols.current), ...rectOf(rect) };
    touch((list) => [...list, block]);
    setSel(block.id);
    setBorn(block.id);
    reveal.current = block.id;
    return block;
  };
  const addBottom = (kind: BlockKind) => {
    const at = latestCols.current;
    const h = startRows(kind, at);
    return addAt(kind, freeSpot(latest.current, at, h, at, usedRows(latest.current) + 1));
  };
  const copy = (id: string) => {
    const src = blocks.find((b) => b.id === id);
    if (!src || RETIRED_KINDS.has(src.kind) || blocks.length >= BLOCKS_MAX) return;
    const spot = freeSpot(blocks, src.w, src.h, cols, src.row);
    if (!fits(blocks, spot, cols)) return;
    const twin = { ...src, ...spot, id: newId(), items: src.items.map((i) => ({ ...i })) };
    touch((list) => [...list, twin]);
    setSel(twin.id);
    setBorn(twin.id);
    reveal.current = twin.id;
  };
  const remove = (id: string) => {
    const order = readingOrder(blocks);
    const at = order.findIndex((b) => b.id === id);
    const next = order[at + 1]?.id ?? order[at - 1]?.id ?? null;
    touch((list) => list.filter((b) => b.id !== id));
    setSel(next);
    focusTo.current = next ?? '';
  };
  const discard = () => {
    saveNow.current = true;
    const back = gridded(live.blocks, live.cols).map((b) => ({ ...b, items: b.items.map((i) => ({ ...i })) }));
    record();
    apply(back, live.cols, pcolsOf(live.pcols));
    keepSel(back);
  };
  const pickDensity = (p: GridPreset) => {
    const to = GRID_PRESETS[p];
    const from = latestCols.current;
    if (to === from) return;
    switches.current += 1;
    record(`density:${switches.current}`);
    apply(rescaled(latest.current, from, to), to);
    if (sel) reveal.current = sel;
  };
  const pickPhoneDensity = (p: GridPreset) => {
    const to = PHONE_PRESETS[p];
    if (to === latestPcols.current) return;
    switches.current += 1;
    record(`phone-density:${switches.current}`);
    apply(latest.current, latestCols.current, to);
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
    if (kind !== 'image' && key) {
      const sent = await uploads.run(key, null, async (onProgress) => api.saveAboutFile(name, kind, file, onProgress));
      return sent ? sent.id : null;
    }
    if (kind !== 'image') return (await api.saveAboutFile(name, kind, file)).id;
    if (!key) return (await api.saveAboutFile(name, kind, await fitPicture(file, ABOUT_PICTURE_MAX))).id;
    const preview = (await isHeic(file)) ? null : file;
    const saved = await uploads.run(key, preview, async (onProgress) => api.saveAboutFile(name, kind, await fitPicture(file, ABOUT_PICTURE_MAX), onProgress));
    return saved ? saved.id : null;
  };
  const pickPicture = (id: string) => {
    setSel(id);
    pictureFor.current = id;
    pictureInput.current?.click();
  };
  const placePicture = async (id: string, file: File) => {
    const saved = await upload('image', file, `${id}:file`);
    if (saved !== null) patch(id, { file: saved, video: false });
  };
  const placeVideo = async (id: string, file: File) => {
    const saved = await upload('video', file, `${id}:file`);
    if (saved !== null) patch(id, { file: saved, video: true });
  };
  const placeMedia = (id: string, file: File) => (isVideoFile(file) ? placeVideo(id, file) : placePicture(id, file));
  const onPicture = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    const id = pictureFor.current;
    pictureFor.current = null;
    if (!file || id === null) return;
    if (isVideoFile(file)) await placeVideo(id, file);
    else await cropAndPlace(id, file);
  };
  const cropSpec = (b: AboutBlock): PictureSpec => {
    const at = latestCols.current;
    const aspect = (unitPx(at) * b.w - gapFor(at)) / (unitPx(at) * b.h - gapFor(at));
    const size =
      aspect >= 1
        ? { width: CROP_LONG, height: Math.max(1, Math.round(CROP_LONG / aspect)) }
        : { width: Math.max(1, Math.round(CROP_LONG * aspect)), height: CROP_LONG };
    return { title: 'this picture', size, qualities: [0.9, 0.8, 0.7], max: ABOUT_PICTURE_MAX, animates: true };
  };
  const cropAndPlace = async (id: string, file: File) => {
    const b = latest.current.find((x) => x.id === id);
    if (!b) return;
    const cut = await cropPicture(file, cropSpec(b));
    if (!cut) return;
    await placePicture(id, cut instanceof File ? cut : new File([cut], 'picture', { type: cut.type }));
  };
  const changePicture = async (id: string) => {
    const b = latest.current.find((x) => x.id === id);
    if (!b) return;
    setSel(id);
    if (b.file === 0 || isVideo(b)) {
      pickPicture(id);
      return;
    }
    try {
      const res = await fetch(fileSrc(name, b.file));
      if (!res.ok) throw new Error(String(res.status));
      const blob = await res.blob();
      await cropAndPlace(id, new File([blob], 'picture', { type: blob.type }));
    } catch {
      pickPicture(id);
    }
  };
  const pictureAt = (target: EventTarget | null) =>
    target instanceof Element ? (target.closest<HTMLElement>('[data-block][data-kind="image"]')?.dataset.block ?? null) : null;
  const pictureDrop = {
    onDragOver: (e: DragEvent<HTMLDivElement>) => {
      if (!isFileDrag(e.dataTransfer)) return;
      e.preventDefault();
      const id = carriesMedia(e.dataTransfer) ? pictureAt(e.target) : null;
      e.dataTransfer.dropEffect = id ? 'copy' : 'none';
      setDropOn(id);
    },
    onDragLeave: (e: DragEvent<HTMLDivElement>) => {
      if (!(e.relatedTarget instanceof Node) || !e.currentTarget.contains(e.relatedTarget)) setDropOn(null);
    },
    onDrop: (e: DragEvent<HTMLDivElement>) => {
      if (!isFileDrag(e.dataTransfer)) return;
      e.preventDefault();
      setDropOn(null);
      const id = pictureAt(e.target);
      const [file] = mediaFiles([...e.dataTransfer.files]);
      if (!id || !file) return;
      setSel(id);
      void placeMedia(id, file);
    }
  };

  const small = width > 0 && width < PHONE_AT;
  const phone = view === 'phone';
  const gridOn = !phone && !preview;
  const scaled = small && gridOn;
  const scale = !scaled ? 1 : zoom ? Math.max(1, TOUCH_CELL / cellPx(DESIGN_WIDTH, cols)) : width > 0 ? Math.min(1, width / DESIGN_WIDTH) : 1;
  useLayoutEffect(() => {
    zoomRef.current = scale;
  }, [scale]);

  useEffect(() => {
    if (!landed) return;
    const t = window.setTimeout(() => setLanded(null), 200);
    return () => window.clearTimeout(t);
  }, [landed]);
  useEffect(() => {
    if (!born) return;
    const t = window.setTimeout(() => setBorn(null), 250);
    return () => window.clearTimeout(t);
  }, [born]);
  useEffect(
    () => () => {
      if (pillTimer.current !== null) window.clearTimeout(pillTimer.current);
    },
    []
  );

  const pitchOf = (width: number) => {
    const at = latestCols.current;
    return cellPx(width, at) + gapFor(at);
  };
  const pitch = () => {
    const g = gridRef.current;
    const s = zoomRef.current;
    return g ? pitchOf(g.getBoundingClientRect().width / s) * s : unitPx(latestCols.current);
  };
  const cellAt = (x: number, y: number) => {
    const g = gridRef.current?.getBoundingClientRect();
    if (!g) return null;
    const at = latestCols.current;
    const s = zoomRef.current;
    return cellAtPoint((x - g.left) / s, (y - g.top) / s, pitchOf(g.width / s), at, rowsMax(at));
  };

  const bottom = (r: Rect) => r.row + r.h - 1;
  const reach = Math.max(dragReach, moving ? bottom(moving.rect) : 0, paint ? bottom(paint.rect) : 0);
  const rows = editRows(blocks, cols, reach);
  const rowsRef = useRef(rows);
  const base = Math.max(usedRows(blocks), rowsMin(cols));
  const pickRect = pick ? (pick.rect ?? freeRun(blocks, pick.col, pick.row, cols, pickKind ? startRows(pickKind, cols) : 1)) : null;
  const foot = moving ? { rect: moving.rect, bad: moving.bad } : paint ? paint : pickRect ? { rect: pickRect, bad: false } : null;
  const skip = moving && !moving.keys ? moving.id : undefined;
  const occ = useMemo(() => occupancy(blocks, cols), [blocks, cols]);
  useLayoutEffect(() => {
    occCache.current = { list: blocks, cols, occ };
  }, [blocks, cols, occ]);
  const homeAt = (() => {
    const [c = 0, r = 0] = (home ?? '').split(':').map(Number);
    if (c >= 1 && c <= cols && r >= 1 && r <= rows && occupant(occ, c, r, skip) === null) return { col: c, row: r };
    return firstEmpty(occ, rows, skip);
  })();
  const geo = geoOf(scaled && gridWidth > 0 ? DESIGN_WIDTH : gridWidth, cols, rows);
  const geoRef = useRef(geo);
  useLayoutEffect(() => {
    rowsRef.current = rows;
    geoRef.current = geo;
  });

  const focusAt = (col: number, row: number) => {
    const g = gridRef.current;
    if (!g || col < 1 || col > cols || row < 1 || row > rows) return;
    const id = occupant(occOf(), col, row);
    if (id) {
      g.querySelector<HTMLElement>(`[data-block="${CSS.escape(id)}"] > [role=button]`)?.focus();
      return;
    }
    flushSync(() => setHome(`${col}:${row}`));
    cursorRef.current?.focus();
  };
  const stepFrom = (r: Rect, key: string): boolean => {
    const d = ARROWS[key];
    if (!d) return false;
    const [dx, dy] = d;
    focusAt(dx > 0 ? r.col + r.w : dx < 0 ? r.col - 1 : r.col, dy > 0 ? r.row + r.h : dy < 0 ? r.row - 1 : r.row);
    return true;
  };

  const openPick = (col: number, row: number, rect: Rect | null) => {
    if (latest.current.length >= BLOCKS_MAX) {
      setStatus(`${BLOCKS_MAX} blocks at most`);
      return;
    }
    setSel(null);
    setPickKind(null);
    setPick({ col, row, rect });
  };
  const closePick = (back: boolean) => {
    const p = pick;
    setPick(null);
    setPickKind(null);
    if (back && p) focusAt(p.col, p.row);
  };
  const choose = (kind: BlockKind) => {
    const p = pick;
    if (!p) return;
    setPick(null);
    setPickKind(null);
    const rect = p.rect ?? freeRun(latest.current, p.col, p.row, latestCols.current, startRows(kind, latestCols.current));
    if (!rect) return;
    const block = addAt(kind, rect);
    if (block) focusTo.current = block.id;
    if (block && kind === 'image') pickPicture(block.id);
  };

  const onCellDown = (e: PointerEvent<HTMLElement>, col: number, row: number) => {
    if (press.current || (e.pointerType === 'mouse' && e.button !== 0)) return;
    const pointer = e.pointerId;
    const touchy = e.pointerType === 'touch';
    const drawy = touchy && scaled;
    const x0 = e.clientX;
    const y0 = e.clientY;
    const t0 = e.timeStamp;
    let rect: Rect = { col, row, w: 1, h: 1 };
    let painted = false;
    let drawing = false;
    let gone = false;
    const held = (at: number) => at - t0 >= DRAW_HOLD;
    const startDraw = () => {
      if (drawing || gone) return;
      drawing = true;
      setPaint({ rect, bad: !fitsIn(occOf(), rect) });
      buzz();
    };
    const hold = drawy ? window.setTimeout(startDraw, DRAW_HOLD) : null;
    const onMove = (ev: globalThis.PointerEvent) => {
      if (ev.pointerId !== pointer) return;
      if (touchy && !drawy) return;
      if (drawy && !drawing) {
        if (gone) return;
        if (!held(ev.timeStamp)) {
          if (Math.hypot(ev.clientX - x0, ev.clientY - y0) > 8) gone = true;
          return;
        }
        startDraw();
      }
      const at = cellAt(ev.clientX, ev.clientY);
      if (!at || (!painted && at.col === col && at.row === row)) return;
      const now = latestCols.current;
      const next = { col: Math.min(at.col, col), row: Math.min(at.row, row), w: Math.abs(at.col - col) + 1, h: Math.min(hMax(now), Math.abs(at.row - row) + 1) };
      if (painted && next.col === rect.col && next.row === rect.row && next.w === rect.w && next.h === rect.h) return;
      painted = true;
      rect = next;
      if (drawy) buzz();
      setPaint({ rect, bad: !fitsIn(occOf(), rect) });
    };
    const onTouch = (ev: TouchEvent) => {
      if (ev.touches.length > 1) {
        gone = true;
        drawing = false;
        painted = false;
        setPaint(null);
        return;
      }
      if (!gone && (drawing || held(ev.timeStamp))) ev.preventDefault();
    };
    const done = (ev: globalThis.PointerEvent) => {
      if (ev.pointerId !== pointer) return;
      if (hold !== null) window.clearTimeout(hold);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', done);
      window.removeEventListener('pointercancel', done);
      window.removeEventListener('touchmove', onTouch);
      setPaint(null);
      if (ev.type !== 'pointerup' || gone) return;
      if (!painted) openPick(col, row, null);
      else if (fitsIn(occOf(), rect)) openPick(rect.col, rect.row, rect);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', done);
    window.addEventListener('pointercancel', done);
    if (drawy) window.addEventListener('touchmove', onTouch, { passive: false });
  };
  const onCellKey = (e: KeyboardEvent<HTMLButtonElement>, col: number, row: number) => {
    if (stepFrom({ col, row, w: 1, h: 1 }, e.key)) {
      e.preventDefault();
      return;
    }
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    openPick(col, row, null);
  };

  const hoverAt = useRef<{ x: number; y: number; target: EventTarget | null } | null>(null);
  const hoverFrame = useRef(0);
  const hoverOff = useRef(true);
  const hideHover = () => {
    hoverAt.current = null;
    const el = hoverRef.current;
    if (el && el.dataset.on !== undefined) delete el.dataset.on;
    const g = gridRef.current;
    if (g && g.style.cursor) g.style.cursor = '';
    drawHoverKnock(svgRef.current, null, geoRef.current);
  };
  const drawHover = () => {
    hoverFrame.current = 0;
    const at = hoverAt.current;
    const g = gridRef.current;
    const el = hoverRef.current;
    if (!at || !g || !el) return;
    if (hoverOff.current || press.current || (at.target instanceof Element && at.target.closest('[data-block]'))) {
      hideHover();
      return;
    }
    const box = g.getBoundingClientRect();
    const s = zoomRef.current;
    const x = (at.x - box.left) / s;
    const y = (at.y - box.top) / s;
    const geo = geoRef.current;
    if (x < 0 || y < 0 || x >= box.width / s || y >= box.height / s) {
      hideHover();
      return;
    }
    const cell = cellAtPoint(x, y, geo.pitch, geo.cols, geo.rows);
    if (occupant(occOf(), cell.col, cell.row) !== null) {
      hideHover();
      return;
    }
    el.style.transform = `translate(${(cell.col - 1) * geo.pitch}px, ${(cell.row - 1) * geo.pitch}px)`;
    if (el.dataset.on === undefined) el.dataset.on = '';
    el.dataset.cell = `${cell.col}:${cell.row}`;
    g.style.cursor = 'pointer';
    drawHoverKnock(svgRef.current, cell, geo);
  };
  const onGridMove = (e: PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'touch') return;
    hoverAt.current = { x: e.clientX, y: e.clientY, target: e.target };
    if (!hoverFrame.current) hoverFrame.current = window.requestAnimationFrame(drawHover);
  };
  const onGridLeave = () => {
    if (hoverFrame.current) window.cancelAnimationFrame(hoverFrame.current);
    hoverFrame.current = 0;
    hideHover();
  };
  const strayAt = (e: PointerEvent<HTMLElement>) => {
    if (!scaled || e.pointerType !== 'touch') return null;
    const at = cellAt(e.clientX, e.clientY);
    return at && at.row <= rowsRef.current && occupant(occOf(), at.col, at.row) === null ? at : null;
  };
  const onGridDown = (e: PointerEvent<HTMLDivElement>) => {
    const onBlock = e.target instanceof Element && e.target.closest('[data-block]') !== null;
    if (onBlock && (!(e.target instanceof Element) || e.target.closest(NO_GRAB) || !strayAt(e))) return;
    if (onBlock) stray.current = e.timeStamp;
    const at = cellAt(e.clientX, e.clientY);
    if (!at || at.row > rowsRef.current || occupant(occOf(), at.col, at.row) !== null) return;
    if (e.pointerType === 'mouse') {
      e.preventDefault();
      const active = document.activeElement;
      if (active instanceof HTMLElement && active !== e.currentTarget && e.currentTarget.contains(active)) active.blur();
    }
    onCellDown(e, at.col, at.row);
  };
  useEffect(
    () => () => {
      if (hoverFrame.current) window.cancelAnimationFrame(hoverFrame.current);
    },
    []
  );
  const offNow = !gridOn || Boolean(moving || paint || resizing || pick || lifted);
  useLayoutEffect(() => {
    hoverOff.current = offNow;
    if (offNow) hideHover();
  }, [offNow]);

  const showPill = (id: string, on: boolean) => {
    if (pillTimer.current !== null) window.clearTimeout(pillTimer.current);
    pillTimer.current = null;
    setPill({ id, on });
    if (!on) pillTimer.current = window.setTimeout(() => setPill(null), 250);
  };

  const gripKey = (e: KeyboardEvent<HTMLButtonElement>, b: AboutBlock) => {
    const cur = movingRef.current;
    const m = cur && cur.keys && cur.id === b.id ? cur : null;
    if (e.key === ' ' || e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      if (!m) {
        setMoving({ id: b.id, rect: rectOf(b), bad: false, keys: true });
        setSay(`picked up ${blockWord(b)}, column ${b.col} row ${b.row}`);
        return;
      }
      if (m.bad) {
        setSay("can't drop here");
        return;
      }
      patch(b.id, rectOf(m.rect));
      setMoving(null);
      setSay('dropped');
      return;
    }
    if (e.key === 'Escape' && m) {
      e.preventDefault();
      e.stopPropagation();
      setMoving(null);
      setSay('move cancelled');
      return;
    }
    const d = ARROWS[e.key];
    if (!d) return;
    e.preventDefault();
    e.stopPropagation();
    const [dx, dy] = d;
    const from = m ? m.rect : rectOf(b);
    const next = e.shiftKey
      ? { ...from, w: clamp(from.w + dx, 1, cols - from.col + 1), h: clamp(from.h + dy, 1, Math.min(hMax(cols), rowsMax(cols) - from.row + 1)) }
      : { ...from, col: clamp(from.col + dx, 1, cols - from.w + 1), row: clamp(from.row + dy, 1, rowsMax(cols) - from.h + 1) };
    const word = e.shiftKey ? `${next.w}×${next.h}` : `column ${next.col} row ${next.row}`;
    if (m) {
      setMoving({ ...m, rect: next, bad: !fitsIn(occOf(), next, b.id) });
      setSay(word);
      return;
    }
    if (!fitsIn(occOf(), next, b.id)) {
      setSay("can't drop here");
      return;
    }
    patch(b.id, e.shiftKey ? { w: next.w, h: next.h } : { col: next.col, row: next.row });
    if (e.shiftKey) showPill(b.id, false);
    setSay(word);
  };
  const gripBlur = (b: AboutBlock) => {
    const m = movingRef.current;
    if (!m || !m.keys || m.id !== b.id) return;
    setMoving(null);
    if (m.bad) {
      setSay('move cancelled');
      return;
    }
    patch(b.id, rectOf(m.rect));
    setSay('dropped');
  };

  const startMove = (e: PointerEvent<HTMLElement>, id: string, grip: boolean) => {
    if (press.current || phone) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (!grip && strayAt(e)) return;
    const sole = scaled && e.pointerType === 'touch' && !grip && id === sel;
    if (!grip && e.target instanceof Element && e.target.closest(sole ? NO_GRAB_SOLE : NO_GRAB)) return;
    const grid = gridRef.current;
    if (!grid) return;
    if (grip) e.stopPropagation();
    const held = e.pointerType === 'touch' && !grip && !sole;
    const slow = e.pointerType !== 'touch' && !grip;
    let timer: number | null = null;
    let frame = 0;
    const pressedAt = e.timeStamp;
    const longEnough = (at: number) => at - pressedAt >= LONG_PRESS;
    const footAt = (): Moving | null => {
      const b = latest.current.find((x) => x.id === id);
      if (!b) return null;
      const g = grid.getBoundingClientRect();
      const s = zoomRef.current;
      const pt = pitchOf(g.width / s) * s;
      const at = latestCols.current;
      const a = liftAt.current;
      const rect = {
        col: clamp(Math.round((a.x - a.dx - g.left) / pt) + 1, 1, at - b.w + 1),
        row: clamp(Math.round((a.y - a.dy - g.top) / pt) + 1, 1, rowsMax(at) - b.h + 1),
        w: b.w,
        h: b.h
      };
      return { id, rect, bad: !fitsIn(occOf(), rect, id), keys: false };
    };
    const follow = () => {
      const m = footAt();
      const cur = movingRef.current;
      if (!m) return;
      if (!cur) {
        setMoving(m);
        return;
      }
      if (cur.rect.col === m.rect.col && cur.rect.row === m.rect.row && cur.bad === m.bad) return;
      if (scaled && (cur.rect.col !== m.rect.col || cur.rect.row !== m.rect.row)) buzz();
      movingRef.current = m;
      drawFoot(svgRef.current, footRef.current, geoRef.current, m);
      const low = bottom(m.rect);
      if (editRows(latest.current, latestCols.current, low) !== rowsRef.current) setDragReach(low);
    };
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
      setSel(id);
      follow();
      const scroller = scrollerOf(grid);
      const tick = () => {
        if (press.current !== p || !p.live) return;
        const box = scroller?.getBoundingClientRect();
        const speed = edgeSpeed(liftAt.current.y, Math.max(0, box?.top ?? 0), Math.min(window.innerHeight, box?.bottom ?? window.innerHeight));
        if (speed !== 0) {
          if (scroller) scroller.scrollBy(0, speed * 18);
          else window.scrollBy(0, speed * 18);
          follow();
        }
        frame = window.requestAnimationFrame(tick);
      };
      frame = window.requestAnimationFrame(tick);
    };
    const onMove = (ev: globalThis.PointerEvent) => {
      if (ev.pointerId !== p.pointer) return;
      if (!p.live) {
        const far = Math.hypot(ev.clientX - p.x, ev.clientY - p.y);
        if (held) {
          if (far <= 8) return;
          if (!longEnough(ev.timeStamp)) {
            end(false);
            return;
          }
          if (timer !== null) window.clearTimeout(timer);
          timer = null;
          lift();
          if (!p.live) return;
        } else {
          if (far < 4) return;
          if (timer !== null) window.clearTimeout(timer);
          timer = null;
          lift();
        }
      }
      liftAt.current = { ...liftAt.current, x: ev.clientX, y: ev.clientY };
      place();
      follow();
    };
    const onUp = (ev: globalThis.PointerEvent) => {
      if (ev.pointerId !== p.pointer) return;
      if (p.live) dragged.current = ev.timeStamp;
      end(p.live && ev.type === 'pointerup');
    };
    const onKey = (ev: globalThis.KeyboardEvent) => {
      if (ev.key !== 'Escape') return;
      ev.preventDefault();
      ev.stopPropagation();
      end(false);
    };
    const onTouch = (ev: TouchEvent) => {
      if (sole && ev.touches.length > 1) {
        end(false);
        return;
      }
      if (p.live || (held && longEnough(ev.timeStamp)) || sole) ev.preventDefault();
    };
    const end = (commit: boolean) => {
      if (press.current !== p) return;
      press.current = null;
      if (timer !== null) window.clearTimeout(timer);
      window.cancelAnimationFrame(frame);
      setLifted(null);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('touchmove', onTouch);
      if (grid.hasPointerCapture(p.pointer)) grid.releasePointerCapture(p.pointer);
      const m = movingRef.current;
      setMoving(null);
      setDragReach(0);
      if (!p.live || !m) return;
      if (!commit) {
        setSay('move cancelled');
        return;
      }
      if (m.bad) {
        setSay("can't drop here");
        return;
      }
      const b = latest.current.find((x) => x.id === id);
      if (b && (b.col !== m.rect.col || b.row !== m.rect.row)) {
        touch((list) => list.map((x) => (x.id === id ? { ...x, col: m.rect.col, row: m.rect.row } : x)));
        setLanded(id);
      }
      setSay('dropped');
    };
    const p: Press = { id, x: e.clientX, y: e.clientY, pointer: e.pointerId, live: false, end };
    press.current = p;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('touchmove', onTouch, { passive: false });
    if (held || slow) timer = window.setTimeout(lift, LONG_PRESS);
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

  useLayoutEffect(() => {
    const m = movingRef.current;
    if (m && !m.keys && gridOn) drawFoot(svgRef.current, footRef.current, geo, m);
  });

  useLayoutEffect(() => {
    if (!gridOn || resizing || movingRef.current || press.current) return;
    const g = gridRef.current;
    if (!g) return;
    const pt = pitchOf(g.getBoundingClientRect().width / zoomRef.current);
    const list = latest.current;
    const grow = new Map<string, number>();
    for (const b of list) {
      if (b.kind === 'image') continue;
      const el = g.querySelector<HTMLElement>(`[data-block="${CSS.escape(b.id)}"] [data-fit]`);
      if (!el) continue;
      const over = el.scrollHeight - el.clientHeight;
      if (over <= 1) continue;
      const h = Math.min(biggest(list, b, latestCols.current).h, b.h + Math.ceil(over / pt));
      if (h > b.h) grow.set(b.id, h);
    }
    if (grow.size === 0) return;
    const last = lastKey.current?.key;
    touch((now) => now.map((b) => (grow.has(b.id) ? { ...b, h: grow.get(b.id) ?? b.h } : b)), last?.startsWith('density:') ? last : 'grow');
  }, [blocks, cols, view, width, gridOn, resizing, moving]);

  const cellOf = (id: string) => gridRef.current?.querySelector<HTMLElement>(`[data-block="${CSS.escape(id)}"] > [role=button]`);

  const cells = () => [...(gridRef.current?.querySelectorAll<HTMLElement>(CELL) ?? [])];
  const focusBy = (from: HTMLElement, by: number) => {
    const all = cells();
    all[all.indexOf(from) + by]?.focus();
  };
  const openModal = (id: string) => {
    setSel(id);
    setModal(id);
  };
  const closeModal = () => {
    const id = modal;
    setModal(null);
    if (id) cellOf(id)?.focus({ preventScroll: true });
  };

  const cellKey = (e: KeyboardEvent<HTMLDivElement>, b: AboutBlock, on: boolean) => {
    if (e.target !== e.currentTarget) return;
    if (e.key === 'Escape' && on) {
      e.preventDefault();
      setSel(null);
      return;
    }
    const step = ARROWS[e.key];
    if (gridOn && step && e.altKey && !e.shiftKey && !e.metaKey && !e.ctrlKey) {
      e.preventDefault();
      nudge(b, step);
      return;
    }
    if (gridOn ? stepFrom(b, e.key) : false) {
      e.preventDefault();
      return;
    }
    const by = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
    if (by) {
      e.preventDefault();
      focusBy(e.currentTarget, by);
      return;
    }
    if (e.key !== 'e' && e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    openModal(b.id);
  };
  const nudge = (b: AboutBlock, [dx, dy]: [number, number]) => {
    const next = { ...rectOf(b), col: clamp(b.col + dx, 1, cols - b.w + 1), row: clamp(b.row + dy, 1, rowsMax(cols) - b.h + 1) };
    if ((next.col === b.col && next.row === b.row) || !fitsIn(occOf(), next, b.id)) {
      setSay("can't drop here");
      return;
    }
    patch(b.id, { col: next.col, row: next.row });
    setSay(`column ${next.col} row ${next.row}`);
  };
  const cellClick = (e: MouseEvent<HTMLDivElement>, b: AboutBlock) => {
    if (!tapOpens(e.timeStamp, dragged.current, stray.current, scaled)) return;
    openModal(b.id);
  };
  const sizeTo = (id: string, w: number, n: number) => {
    const b = latest.current.find((x) => x.id === id);
    const el = gridRef.current?.querySelector<HTMLElement>(`[data-block="${CSS.escape(id)}"]`);
    if (!b || !el) return;
    const r = { ...rectOf(b), w, h: n };
    el.style.gridColumn = `${r.col} / span ${r.w}`;
    el.style.gridRow = `${r.row} / span ${r.h}`;
    const tag = el.querySelector('#about-size-pill');
    if (tag) tag.textContent = `${r.w}×${r.h}`;
    drawKnock(svgRef.current, id, r, geoRef.current);
  };
  const sizeFits = (id: string, w: number, n: number) => {
    const b = latest.current.find((x) => x.id === id);
    return b !== undefined && fitsIn(occOf(), { ...rectOf(b), w, h: n }, id);
  };
  const sizePreview = (id: string, axis: 'w' | 'h', n: number) => {
    const b = latest.current.find((x) => x.id === id);
    const el = gridRef.current?.querySelector<HTMLElement>(`[data-block="${CSS.escape(id)}"]`);
    if (!b || !el) return;
    const r = { ...rectOf(b), [axis]: n };
    el.style.gridColumn = `${r.col} / span ${r.w}`;
    el.style.gridRow = `${r.row} / span ${r.h}`;
    const tag = el.querySelector('#about-size-pill');
    if (tag) tag.textContent = `${r.w}×${r.h}`;
    drawKnock(svgRef.current, id, r, geoRef.current);
  };
  const sizeHeld = (id: string, held: boolean) => {
    setResizing(held);
    showPill(id, held);
  };
  const handlers: CellHandlers = {
    startMove,
    contextMenu: (e: MouseEvent<HTMLDivElement>) => {
      if (press.current) e.preventDefault();
    },
    click: cellClick,
    keyDown: cellKey,
    gripKey,
    gripBlur,
    patch,
    remove,
    pitch,
    sizePreview,
    sizeTo,
    sizeFits,
    sizeHeld
  };
  const latestHandlers = useRef<CellHandlers | null>(null);
  useLayoutEffect(() => {
    latestHandlers.current = handlers;
  });
  const [h] = useState<CellHandlers>(() => {
    const at = () => latestHandlers.current as CellHandlers;
    return {
      startMove: (...a) => at().startMove(...a),
      contextMenu: (...a) => at().contextMenu(...a),
      click: (...a) => at().click(...a),
      keyDown: (...a) => at().keyDown(...a),
      gripKey: (...a) => at().gripKey(...a),
      gripBlur: (...a) => at().gripBlur(...a),
      patch: (...a) => at().patch(...a),
      remove: (...a) => at().remove(...a),
      pitch: () => at().pitch(),
      sizePreview: (...a) => at().sizePreview(...a),
      sizeTo: (...a) => at().sizeTo(...a),
      sizeFits: (...a) => at().sizeFits(...a),
      sizeHeld: (...a) => at().sizeHeld(...a)
    };
  });

  const shown = phone ? readingOrder(blocks.filter((b) => shownOn(b, true))) : blocks;
  const blockNodes = shown.map((b) => {
    const keyMove = moving?.id === b.id && moving.keys;
    const ghost = moving?.id === b.id && !moving.keys;
    const on = b.id === sel && !ghost;
    const tools = on;
    const room = gridOn && tools ? biggest(blocks, b, cols) : null;
    return (
      <EditorCell
        key={b.id}
        b={b}
        name={name}
        meta={meta}
        phone={phone}
        gridOn={gridOn}
        cols={cols}
        pcols={pcols}
        on={on}
        ghost={ghost}
        keyMove={keyMove}
        anyMoving={moving !== null}
        tools={tools}
        roomW={room?.w ?? 0}
        roomH={room?.h ?? 0}
        landed={landed === b.id}
        born={born === b.id}
        dropOn={dropOn === b.id}
        busy={cellUpload(b.id)}
        pill={pill?.id === b.id ? pill.on : null}
        docked={scaled}
        h={h}
      />
    );
  });
  const selBlock = scaled ? blocks.find((b) => b.id === sel) : undefined;
  const dock = selBlock && !moving && !lifted && !pick && !sheet && !modal && <BlockDock b={selBlock} onRemove={() => h.remove(selBlock.id)} />;
  const modalBlock = modal ? blocks.find((b) => b.id === modal) : undefined;
  const modalRoom = modalBlock && gridOn ? biggest(blocks, modalBlock, cols) : null;
  const modalNode = modalBlock && (
    <BlockModal
      b={modalBlock}
      name={name}
      meta={meta}
      phone={phone}
      small={small}
      cell={modalCell}
      size={modalRoom && modalRoom.w > 0 && modalRoom.h > 0 ? { w: modalBlock.w, h: modalBlock.h, maxW: modalRoom.w, maxH: modalRoom.h } : undefined}
      upload={upload}
      uploads={uploads.states}
      onPatch={(part) => patch(modalBlock.id, part)}
      onPicture={() => void changePicture(modalBlock.id)}
      onDuplicate={() => {
        setModal(null);
        copy(modalBlock.id);
      }}
      onRemove={() => {
        setModal(null);
        remove(modalBlock.id);
      }}
      onClose={closeModal}
    />
  );

  const quietCells = Boolean(moving || paint || resizing);
  const marks = gridOn && gridWidth > 0 && (
    <>
      <MarkerLayer
        g={geo}
        base={base}
        blocks={blocks}
        skip={skip}
        hole={cursorOn && homeAt && !quietCells ? { ...homeAt, w: 1, h: 1 } : null}
        foot={foot}
        svgRef={svgRef}
      />
      <HoverMark g={geo} markRef={hoverRef} />
    </>
  );
  const cursor = gridOn && homeAt && (
    <CellCursor
      col={homeAt.col}
      row={homeAt.row}
      quiet={quietCells}
      cursorRef={cursorRef}
      onKeyDown={(e) => onCellKey(e, homeAt.col, homeAt.row)}
      onFocus={() => {
        setHome(`${homeAt.col}:${homeAt.row}`);
        setCursorOn(true);
      }}
      onBlur={() => setCursorOn(false)}
    />
  );

  const canvasProps = { id: 'about-canvas' };

  const pickView = (next: View) => setView(next);
  const touchMin = { '--grid-min': `${cols * TOUCH_CELL + (cols - 1) * gapFor(cols)}px` } as CSSProperties;

  const grid = (
    <GridFrame
      phone={false}
      rows={rows}
      cols={cols}
      fixed
      gridRef={setGrid}
      role="group"
      aria-label="page grid"
      {...canvasProps}
      onPointerDown={onGridDown}
      onPointerMove={onGridMove}
      onPointerLeave={onGridLeave}
      className={cn('relative', moving && !moving.keys && 'cursor-grabbing [&_*]:cursor-grabbing')}
    >
      {marks}
      {cursor}
      {blockNodes}
      {foot && <Footprint rect={foot.rect} bad={foot.bad} rows={rows} footRef={footRef} />}
    </GridFrame>
  );

  const canvas = (
    <div className={cn('relative', phone && 'mx-auto w-[390px] max-w-full rounded-panel border border-primaryStroke bg-background p-2')} {...pictureDrop}>
      {scaled ? (
        <div id="about-fit" data-zoom={zoom || undefined} className={cn(zoom && '-mx-4 -mb-3 overflow-x-auto overscroll-x-contain px-4 pb-3')}>
          <div style={{ width: DESIGN_WIDTH * scale, height: (rows * cellPx(DESIGN_WIDTH, cols) + (rows - 1) * gapFor(cols)) * scale }}>
            <div style={{ width: DESIGN_WIDTH, transform: `scale(${scale})`, '--about-unzoom': 1 / scale } as CSSProperties} className="origin-top-left">
              {grid}
            </div>
          </div>
        </div>
      ) : gridOn ? (
        <div className="[@media(pointer:coarse)]:-mx-4 [@media(pointer:coarse)]:-mb-3 [@media(pointer:coarse)]:overflow-x-auto [@media(pointer:coarse)]:overscroll-x-contain [@media(pointer:coarse)]:px-4 [@media(pointer:coarse)]:pb-3">
          <div style={touchMin} className="[@media(pointer:coarse)]:min-w-[var(--grid-min)]">
            {grid}
          </div>
        </div>
      ) : (
        <GridFrame phone rows={0} cols={cols} pcols={pcols} gridRef={setGrid} {...canvasProps} className="relative">
          {blockNodes}
        </GridFrame>
      )}
      <span role="status" aria-live="polite" className="sr-only">
        {say}
      </span>
      {pick && gridOn && (
        <CellPicker anchor={() => document.getElementById('about-footprint')} frame={() => gridRef.current} onPick={choose} onHover={setPickKind} onClose={closePick} />
      )}
    </div>
  );

  const addButton = (phone || scaled) && (
    <Button id="about-add" size="sm" variant="outline" className="h-11 w-full gap-1.5" aria-haspopup="dialog" onClick={() => setSheet(true)}>
      <RiAddLine size={16} aria-hidden />
      add
    </Button>
  );

  const publishWord = publishing ? 'publishing…' : finishWord(changed);
  const inBar = bar !== null && !bar.compact;
  const tool = !bar ? TOOL : bar.compact ? cn(TOOL, 'shrink-0 bubble:size-10') : cn(TOOL, 'size-8 shrink-0');
  const act = inBar ? 'h-8 shrink-0 px-3 py-0 text-xs' : 'px-2.5 py-1 text-xs max-md:min-h-0';
  const zoomWord = zoom ? 'fit to screen' : 'zoom in';
  const tools = (
    <>
      <AboutSettings cols={cols} pcols={pcols} phone={phone} tool={bar ? tool : undefined} onDensity={pickDensity} onPhoneDensity={pickPhoneDensity} onView={pickView} />
      <div className="flex shrink-0 gap-1">
        <Tooltip content="undo">
          <button id="about-undo" type="button" aria-label="undo" aria-keyshortcuts="Control+Z Meta+Z" disabled={steps.back === 0} onClick={undo} className={tool}>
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
            className={tool}
          >
            <RiArrowGoForwardLine size={14} aria-hidden />
          </button>
        </Tooltip>
        {scaled && !bar?.compact && (
          <Tooltip content={zoomWord}>
            <button
              id="about-zoom"
              type="button"
              aria-label={zoomWord}
              aria-pressed={zoom}
              onClick={() => setZoom((z) => !z)}
              className={cn(tool, zoom && 'border-primaryBlue text-primaryBlue')}
            >
              {zoom ? <RiZoomOutLine size={14} aria-hidden /> : <RiZoomInLine size={14} aria-hidden />}
            </button>
          </Tooltip>
        )}
      </div>
    </>
  );
  const sayNow = unsaved ? NOT_SAVED : status || (changed ? 'not published yet' : '');
  const retryButton = unsaved && (
    <Button id="about-retry-save" size="sm" className={act} onClick={retry}>
      retry
    </Button>
  );
  const statusLine = (
    <span role="status" className="ml-auto flex min-w-0 items-center gap-2 text-xs text-textTertiary">
      <span className="min-w-0 truncate">{sayNow}</span>
      {retryButton}
    </span>
  );
  const previewButton = (
    <Button id="about-preview" size="sm" className={act} aria-pressed={preview} onClick={() => setPreview((p) => !p)}>
      {preview ? 'edit' : 'preview'}
    </Button>
  );
  const discardButton = changed && (
    <Button id="about-discard" size="sm" variant="outline-danger" className={act} disabled={publishing} onClick={() => setAsking(true)}>
      discard
    </Button>
  );
  const doneButton = (
    <Button
      id="about-done"
      size="sm"
      variant="primary"
      className={bar?.compact ? 'h-11 shrink-0 px-3 py-0 text-sm bubble:h-10 bubble:min-h-10' : act}
      disabled={publishing || unsaved}
      aria-busy={publishing}
      onClick={() => void done()}
    >
      {publishWord}
    </Button>
  );
  const moreItems: MenuItem[] = [
    ...(scaled ? [{ key: 'zoom', id: 'about-zoom', label: zoomWord, onPick: () => setZoom((z) => !z) }] : []),
    { key: 'preview', id: 'about-preview', label: preview ? 'edit' : 'preview', onPick: () => setPreview((p) => !p) },
    ...(changed && !publishing ? [{ key: 'discard', id: 'about-discard', label: 'discard', danger: true, divider: true, onPick: () => setAsking(true) }] : [])
  ];
  const barStart = bar?.compact ? (
    <>
      {tools}
      <span role="status" className="sr-only">
        {sayNow}
      </span>
    </>
  ) : (
    <>
      {tools}
      <span role="status" className="flex min-w-0 items-center text-xs text-textTertiary max-lg:sr-only">
        <span className="min-w-0 truncate">{sayNow}</span>
      </span>
    </>
  );
  const barEnd = bar?.compact ? (
    <>
      {retryButton}
      <MenuButton id="about-more" menuId="about-more-menu" label="more" items={moreItems} className={cn(tool, preview && 'border-primaryBlue text-primaryBlue')}>
        <RiMore2Fill size={16} aria-hidden />
      </MenuButton>
      {doneButton}
    </>
  ) : (
    <>
      {retryButton}
      {previewButton}
      {discardButton}
      {doneButton}
    </>
  );

  return (
    <div ref={setFrame} id="about-editor" className={cn('flex flex-col gap-3', scaled && 'pb-16')}>
      {bar ? (
        <>
          {bar.start && createPortal(barStart, bar.start)}
          {bar.end && createPortal(barEnd, bar.end)}
        </>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          {tools}
          {statusLine}
          {previewButton}
          {discardButton}
          {doneButton}
        </div>
      )}
      {preview ? (
        <div id="about-preview-page" className={cn(phone && 'mx-auto w-[390px] max-w-full rounded-panel border border-primaryStroke bg-background p-2')}>
          <PageView blocks={blocks} cols={cols} pcols={pcols} meta={meta} name={name} phone={phone} />
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          {addButton}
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
          className="pointer-events-none fixed inset-auto left-0 top-0 m-0 overflow-hidden rounded-card border border-primaryBlue bg-background p-0 opacity-60"
        >
          {scale === 1 ? (
            <BlockView b={lifted.block} name={name} meta={meta} phone={phone} edit />
          ) : (
            <div style={{ width: lifted.w / scale, height: lifted.h / scale, transform: `scale(${scale})` }} className="origin-top-left">
              <BlockView b={lifted.block} name={name} meta={meta} phone={phone} edit />
            </div>
          )}
        </div>
      )}
      {dock}
      {modalNode}
      {sheet && (
        <AboutSheet id="about-add-sheet" label="add" onClose={() => setSheet(false)}>
          <div className={cn('grid gap-2 pb-2', PICK_GRID[PICK_COLS])}>
            {ADD_KINDS.map((kind) => (
              <Button
                key={kind}
                id={`about-pick-${kind}`}
                size="sm"
                className="h-16 flex-col gap-1 px-1 text-xs font-normal"
                onClick={() => {
                  setSheet(false);
                  const block = addBottom(kind);
                  if (block && kind === 'image') pickPicture(block.id);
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
      <input ref={pictureInput} id="about-picture-file" type="file" accept="image/*,video/mp4,video/webm" className="hidden" onChange={(e) => void onPicture(e)} />
    </div>
  );
}
