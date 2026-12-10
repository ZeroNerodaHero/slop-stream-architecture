import { RiCloseLine } from '@remixicon/react';
import { type KeyboardEvent, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { type AboutBlock, kindWord, todayIndex, WANTS } from '@/infra/about-blocks';
import { type UploadState } from '@/infra/upload';
import { Tooltip } from '@/shared-components/Tooltip';
import { useStackedWindow } from '@/shared-components/useStackedWindow';
import { cn } from '@/utils/cn';

import { BlockSettings, type Size, TOOL, type Upload } from './BlockTools';
import { BlockView, type PageMeta } from './BlockView';
import { FormatRow } from './FormatTools';
import { KIND_ICON } from './GridParts';

type Fit = { w: number; h: number; k: number };

const MOST = 1.75;
const FOCUSABLE = 'button:not(:disabled), input:not(:disabled), textarea, a[href], [contenteditable="true"], [tabindex="0"]';
const POP_MS = 220;
const LIVE = 'input, textarea, button, a, [contenteditable="true"], [role=slider]';

const shown = (el: HTMLElement) => el.getClientRects().length > 0;

function typeIn(host: HTMLElement | null): boolean {
  const editable = host?.querySelector<HTMLElement>('[contenteditable="true"]');
  if (!editable) return false;
  editable.focus({ preventScroll: true });
  const r = document.createRange();
  r.selectNodeContents(editable);
  r.collapse(false);
  const s = window.getSelection();
  s?.removeAllRanges();
  s?.addRange(r);
  return true;
}

export function BlockModal({
  b,
  name,
  meta,
  phone,
  small,
  cell,
  size,
  upload,
  uploads,
  onPatch,
  onPicture,
  onDuplicate,
  onRemove,
  onClose
}: {
  b: AboutBlock;
  name: string;
  meta: PageMeta;
  phone: boolean;
  small: boolean;
  cell: () => HTMLElement | null;
  size?: Size;
  upload: Upload;
  uploads: Readonly<Record<string, UploadState>>;
  onPatch: (part: Partial<AboutBlock>) => void;
  onPicture: () => void;
  onDuplicate: () => void;
  onRemove: () => void;
  onClose: () => void;
}) {
  const root = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  const shade = useRef<HTMLDivElement>(null);
  const played = useRef(false);
  const [fit, setFit] = useState<Fit | null>(null);
  const [day, setDay] = useState(todayIndex);
  const days = b.kind === 'schedule' ? { day, onDay: setDay } : {};
  useStackedWindow(root, 'about-block');

  useLayoutEffect(() => {
    const at = cell()?.querySelector<HTMLElement>('[data-fit]');
    const room = stage.current;
    if (!at || !room) return;
    const measure = () => {
      const w = at.offsetWidth;
      const h = at.offsetHeight;
      if (!w || !h) return;
      const cs = getComputedStyle(room);
      const roomW = room.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
      const roomH = small ? window.innerHeight * 0.42 : room.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
      const k = Math.max(0.3, Math.min(MOST, roomW / w, roomH / h));
      setFit((now) => (now && now.w === w && now.h === h && Math.abs(now.k - k) < 0.001 ? now : { w, h, k }));
    };
    measure();
    const watch = new ResizeObserver(measure);
    watch.observe(at);
    watch.observe(room);
    return () => watch.disconnect();
  }, [cell, small]);

  useLayoutEffect(() => {
    if (!fit || played.current) return;
    played.current = true;
    const el = pop.current;
    const panel = box.current;
    const from = cell()?.getBoundingClientRect();
    if (!typeIn(el)) root.current?.querySelector<HTMLElement>('#about-modal-close')?.focus({ preventScroll: true });
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches || !el || !from || !panel) return;
    const to = el.getBoundingClientRect();
    if (!to.width || !to.height || !from.width || !from.height) return;
    const ease = 'cubic-bezier(0.2, 0.8, 0.2, 1)';
    el.animate(
      [
        {
          transformOrigin: 'top left',
          transform: `translate(${from.left - to.left}px, ${from.top - to.top}px) scale(${from.width / to.width}, ${from.height / to.height})`
        },
        { transformOrigin: 'top left', transform: 'none' }
      ],
      { duration: POP_MS, easing: ease }
    );
    panel.animate([{ opacity: 0 }, { opacity: 1 }], { duration: POP_MS, easing: ease });
    shade.current?.animate([{ opacity: 0 }, { opacity: 1 }], { duration: POP_MS, easing: ease });
  }, [fit, cell]);

  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      if (e.defaultPrevented) return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
      return;
    }
    if (e.key !== 'Tab') return;
    const all = [...(box.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])].filter(shown);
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

  const word = kindWord(b.kind);
  const rich = WANTS[b.kind].md === true && b.kind !== 'schedule';

  return createPortal(
    <div ref={root} id="about-block-modal" onKeyDown={onKey} className={cn('fixed inset-0 flex justify-center', small ? 'items-end' : 'items-center p-4')}>
      <div ref={shade} id="about-modal-backdrop" aria-hidden onClick={onClose} className="absolute inset-0 bg-black/60" />
      <section
        ref={box}
        role="dialog"
        aria-modal="true"
        aria-labelledby="about-modal-title"
        className={cn(
          'relative flex flex-col overflow-hidden border border-primaryStroke bg-background text-textPrimary',
          small ? 'max-h-[92dvh] w-full rounded-t-panel border-x-0 border-b-0' : 'h-[min(640px,calc(100dvh-2rem))] w-[min(980px,calc(100vw-2rem))] rounded-panel'
        )}
      >
        <header className="flex shrink-0 items-center gap-2 border-b border-primaryStroke px-3 py-2">
          <h2 id="about-modal-title" className="flex min-w-0 flex-1 items-center gap-1.5 border-l-4 border-primaryBlue pl-3 text-sm font-semibold">
            <span id="about-modal-kind" className="flex size-5 shrink-0 items-center justify-center">
              {KIND_ICON[b.kind]}
            </span>
            <span className="min-w-0 truncate">{word}</span>
          </h2>
          {rich && <FormatRow root={pop} boldOnly={b.kind === 'text'} big={small} />}
          <Tooltip content="close">
            <button id="about-modal-close" type="button" aria-label="close" onClick={onClose} className={TOOL}>
              <RiCloseLine size={16} aria-hidden />
            </button>
          </Tooltip>
        </header>
        <div className={cn('flex min-h-0 flex-1', small ? 'flex-col overflow-y-auto overscroll-contain' : 'flex-row')}>
          <div
            ref={stage}
            className={cn('flex min-w-0 justify-center bg-backgroundSecondary', small ? 'shrink-0 p-4' : 'flex-1 items-center overflow-auto overscroll-contain p-8')}
          >
            {fit && (
              <div
                ref={pop}
                id="about-modal-block"
                onClick={(e) => {
                  if (e.target instanceof Element && e.target.closest(LIVE)) return;
                  typeIn(pop.current);
                }}
                style={{ width: fit.w * fit.k, height: fit.h * fit.k }}
                className="shrink-0"
              >
                <div
                  id="about-modal-face"
                  style={{ width: fit.w, height: fit.h, transform: `scale(${fit.k})`, transformOrigin: 'top left' }}
                  className={cn(!phone && 'overflow-hidden')}
                >
                  <BlockView
                    b={b}
                    name={name}
                    meta={meta}
                    phone={phone}
                    edit
                    ink={{ id: `about-modal-ink-${b.id}`, on: true, editable: true, bar: false, onPatch, ...days }}
                  />
                </div>
              </div>
            )}
          </div>
          <aside
            aria-label="settings"
            className={cn(
              'shrink-0 p-3',
              small
                ? 'border-t border-primaryStroke pb-[max(0.75rem,env(safe-area-inset-bottom))]'
                : 'w-72 overflow-y-auto overscroll-contain border-l border-primaryStroke'
            )}
          >
            <BlockSettings
              block={b}
              name={name}
              onPatch={onPatch}
              upload={upload}
              uploads={uploads}
              size={size}
              onDuplicate={onDuplicate}
              onPicture={onPicture}
              onRemove={onRemove}
            />
          </aside>
        </div>
      </section>
    </div>,
    document.body
  );
}
