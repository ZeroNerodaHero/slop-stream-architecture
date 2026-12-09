import { RiAddLine, RiArrowLeftLine, RiEmotionHappyLine, RiEmotionLine, RiImageLine, RiMicLine } from '@remixicon/react';
import { useAtomValue } from 'jotai';
import { type KeyboardEvent, type ReactNode, type RefObject, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { meAtom } from '@/infra/atoms/auth-atoms';
import { type Emote, emotePickerEmpty, emoteSections, emoteSrc, gridMove, notePicked, useMyEmoteGroup, useMyEmotes } from '@/infra/emotes';
import type { Mood } from '@/infra/mascot';
import type { ComposerElement } from '@/shared-components/ChatTextBox';
import { EMOTE_TIP, EmoteCard } from '@/shared-components/EmoteCard';
import { MoodGrid } from '@/shared-components/MoodGrid';
import { Tooltip } from '@/shared-components/Tooltip';
import { useStackedWindow } from '@/shared-components/useStackedWindow';
import { cn } from '@/utils/cn';

export const ATTACH_GAP = 6;
export const EMOTE_COLUMNS = 5;
const EDGE = 4;
const PRESS = 'transition-[border-color,background-color,color,transform] duration-100 active:scale-[0.97] motion-reduce:active:scale-100 focus-visible:outline-none';
const ROW = cn(
  'flex w-full items-center gap-2 rounded-control border border-primaryStroke bg-background px-3 py-1.5 text-left text-textPrimary hover:border-primaryBlue hover:bg-backgroundTertiary focus-visible:border-primaryBlue max-md:min-h-11',
  PRESS
);
const CELL = cn(
  'flex h-11 w-11 items-center justify-center overflow-hidden rounded-emote border border-primaryStroke bg-background p-1.5 hover:border-primaryBlue hover:bg-backgroundTertiary focus-visible:border-primaryBlue',
  PRESS
);

type View = 'menu' | 'emotes' | 'mood';

interface Row {
  key: string;
  label: string;
  icon: ReactNode;
  onPick?: () => void;
}

export function AttachMenu({
  id,
  className,
  iconSize = 20,
  onImage,
  onVoice,
  composer,
  group,
  mood
}: {
  id: string;
  className: string;
  iconSize?: number;
  onImage?: () => void;
  onVoice?: () => void;
  composer?: RefObject<ComposerElement | null>;
  group?: string | null;
  mood?: { me: string; onPick: (mood: Mood) => void };
}) {
  const mine = useMyEmotes();
  const mineFrom = useMyEmoteGroup();
  const signedIn = !!useAtomValue(meAtom);
  const sections = composer ? emoteSections(mine, group) : [];
  const flat = sections.flatMap((s) => s.emotes);
  const starts = sections.map((_, i) => sections.slice(0, i).reduce((n, s) => n + s.emotes.length, 0));
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<View>('menu');
  const [lit, setLit] = useState(0);
  const [host, setHost] = useState<HTMLElement | null>(null);
  const button = useRef<HTMLButtonElement | null>(null);
  const pop = useRef<HTMLDivElement | null>(null);
  const focusNext = useRef<'first' | 'emotes' | 'mood' | 'cell' | 'mood-cell' | null>(null);
  const shown = open && host !== null;
  useStackedWindow(pop, 'attach', shown);

  function openEmotes() {
    focusNext.current = 'cell';
    setLit(0);
    setView('emotes');
  }

  function openMood() {
    focusNext.current = 'mood-cell';
    setView('mood');
  }

  const close = (back = false) => {
    setOpen(false);
    setView('menu');
    if (back) button.current?.focus({ preventScroll: true });
  };

  const rows: Row[] = [];
  if (onImage) rows.push({ key: 'image', label: 'image', icon: <RiImageLine aria-hidden size={16} />, onPick: onImage });
  if (onVoice) rows.push({ key: 'voice', label: 'voice message', icon: <RiMicLine aria-hidden size={16} />, onPick: onVoice });
  if (mood) rows.push({ key: 'mood', label: 'mood', icon: <RiEmotionLine aria-hidden size={16} /> });
  if (composer && (flat.length > 0 || signedIn)) rows.push({ key: 'emotes', label: 'emotes', icon: <RiEmotionHappyLine aria-hidden size={16} /> });

  useLayoutEffect(() => {
    const el = pop.current;
    if (!shown || !el) return;
    const place = () => {
      const a = button.current?.getBoundingClientRect();
      if (!a) return;
      const vw = document.documentElement.clientWidth;
      const vh = document.documentElement.clientHeight;
      const left = Math.max(EDGE, Math.min(a.left, vw - el.offsetWidth - EDGE));
      const bottom = a.top - ATTACH_GAP;
      el.style.maxHeight = `${Math.max(0, bottom - EDGE)}px`;
      el.style.left = `${left}px`;
      el.style.bottom = `${vh - bottom}px`;
      const got = el.getBoundingClientRect();
      if (Math.abs(got.left - left) > 0.5) el.style.left = `${left + left - got.left}px`;
      if (Math.abs(got.bottom - bottom) > 0.5) el.style.bottom = `${vh - bottom + got.bottom - bottom}px`;
    };
    place();
    const grew = new ResizeObserver(place);
    grew.observe(el);
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    window.visualViewport?.addEventListener('resize', place);
    const outside = (e: PointerEvent) => {
      if (e.target instanceof Node && (pop.current?.contains(e.target) || button.current?.contains(e.target))) return;
      close();
    };
    const escape = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (pop.current?.contains(document.activeElement)) return;
      close();
    };
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('keydown', escape);
    return () => {
      grew.disconnect();
      window.removeEventListener('scroll', place, true);
      window.removeEventListener('resize', place);
      window.visualViewport?.removeEventListener('resize', place);
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('keydown', escape);
    };
  }, [shown]);

  useLayoutEffect(() => {
    const el = pop.current;
    const want = focusNext.current;
    if (!shown || !el || !want) return;
    focusNext.current = null;
    if (want === 'first') el.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus({ preventScroll: true });
    else if (want === 'emotes' || want === 'mood') el.querySelector<HTMLButtonElement>(`[data-pick="${want}"]`)?.focus({ preventScroll: true });
    else if (want === 'mood-cell') el.querySelector<HTMLButtonElement>('[data-mood-cell="0"]')?.focus({ preventScroll: true });
    else (el.querySelector<HTMLButtonElement>(`[data-emote-cell="${lit}"]`) ?? el.querySelector<HTMLButtonElement>(`[id="${id}-emotes-back"]`))?.focus();
  }, [shown, view, lit]);

  function pick(emote: Emote, keep: boolean, keyboard: boolean) {
    notePicked(emote);
    composer?.current?.insertText(`:${emote.name}:`);
    if (!keep) {
      close();
      return;
    }
    if (keyboard) pop.current?.querySelector<HTMLButtonElement>(`[data-emote-cell="${lit}"]`)?.focus({ preventScroll: true });
  }

  function keys(e: KeyboardEvent<HTMLDivElement>) {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      if (view !== 'menu') {
        focusNext.current = view;
        setView('menu');
      } else close(true);
      return;
    }
    if (view === 'menu') {
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      e.preventDefault();
      const all = Array.from(pop.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? []);
      const i = all.indexOf(document.activeElement as HTMLButtonElement);
      all[(i + (e.key === 'ArrowDown' ? 1 : -1) + all.length) % all.length]?.focus();
      return;
    }
    const cell = (document.activeElement as HTMLElement | null)?.getAttribute('data-emote-cell');
    if (cell === null || cell === undefined) return;
    if (e.key === 'Enter') {
      const emote = flat[lit];
      if (!emote) return;
      e.preventDefault();
      pick(emote, e.shiftKey, true);
      return;
    }
    const next = gridMove(
      sections.map((s) => s.emotes.length),
      lit,
      e.key,
      EMOTE_COLUMNS
    );
    if (next === lit && !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) return;
    e.preventDefault();
    focusNext.current = 'cell';
    setLit(next);
  }

  return (
    <>
      <button
        ref={button}
        id={id}
        type="button"
        aria-label="attach"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? `${id}-menu` : undefined}
        onClick={() => {
          setHost(button.current?.closest<HTMLElement>('dialog:modal, [data-sheet-open]') ?? document.body);
          setView('menu');
          focusNext.current = 'first';
          setOpen((was) => !was);
        }}
        className={className}
      >
        <RiAddLine size={iconSize} aria-hidden />
      </button>
      {shown &&
        createPortal(
          <div
            ref={pop}
            id={`${id}-menu`}
            data-attach-view={view}
            onKeyDown={keys}
            onMouseDown={(e) => e.preventDefault()}
            onBlur={(e) => {
              const to = e.relatedTarget;
              if (!(to instanceof Node) || pop.current?.contains(to) || button.current === to) return;
              if (to instanceof Element && to.closest('[data-composer]')) return;
              close();
            }}
            className="fixed left-0 flex flex-col overflow-hidden rounded-panel border border-primaryStroke bg-backgroundSecondary p-1 text-sm"
          >
            {view === 'menu' ? (
              <ul role="menu" aria-label="attach" className="flex min-h-0 min-w-32 flex-col gap-1 overflow-y-auto">
                {rows.map((row) => (
                  <li key={row.key} role="none">
                    <button
                      role="menuitem"
                      type="button"
                      id={`${id}-${row.key}`}
                      data-pick={row.key}
                      className={ROW}
                      onClick={() => {
                        if (row.key === 'emotes') {
                          openEmotes();
                          return;
                        }
                        if (row.key === 'mood') {
                          openMood();
                          return;
                        }
                        close();
                        row.onPick?.();
                      }}
                    >
                      {row.icon}
                      {row.label}
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <div className="flex min-h-0 flex-col gap-1">
                <div className="flex shrink-0 items-center gap-2">
                  <Tooltip content="back">
                    <button
                      type="button"
                      id={`${id}-${view}-back`}
                      aria-label="back"
                      onClick={() => {
                        focusNext.current = view === 'mood' ? 'mood' : 'emotes';
                        setView('menu');
                      }}
                      className={cn(
                        'flex h-7 w-7 shrink-0 items-center justify-center rounded-control border border-primaryStroke bg-background text-textSecondary hover:border-primaryBlue hover:text-textPrimary focus-visible:border-primaryBlue',
                        PRESS
                      )}
                    >
                      <RiArrowLeftLine aria-hidden size={16} />
                    </button>
                  </Tooltip>
                  <span className="font-semibold text-textPrimary">{view}</span>
                </div>
                {view === 'mood' && mood ? (
                  <MoodGrid
                    id={`${id}-mood`}
                    me={mood.me}
                    onPick={(picked) => {
                      close(true);
                      mood.onPick(picked);
                    }}
                  />
                ) : (
                  <div id={`${id}-emotes`} role="group" aria-label="emotes" className="max-h-[188px] min-h-0 overflow-y-auto">
                    {sections.map((section, si) => (
                      <div key={section.group} data-emote-group={section.group}>
                        {sections.length > 1 && <p className="truncate px-0.5 pb-1 pt-1.5 text-xs font-semibold text-textTertiary first:pt-0">{section.group}</p>}
                        <div className="grid grid-cols-[repeat(5,2.75rem)] gap-1">
                          {section.emotes.map((emote, ei) => {
                            const i = (starts[si] ?? 0) + ei;
                            return (
                              <Tooltip key={emote.id} content={<EmoteCard id={emote.id} name={emote.name} info={emote} />} className={EMOTE_TIP}>
                                <button
                                  type="button"
                                  data-emote-cell={i}
                                  data-emote={emote.name}
                                  aria-label={`:${emote.name}:`}
                                  tabIndex={i === lit ? 0 : -1}
                                  onFocus={() => setLit(i)}
                                  onClick={(e) => pick(emote, e.shiftKey, e.detail === 0)}
                                  className={CELL}
                                >
                                  <img src={emoteSrc(emote.id)} alt="" draggable={false} loading="lazy" className="h-auto max-h-full w-auto max-w-full rounded-emote" />
                                </button>
                              </Tooltip>
                            );
                          })}
                        </div>
                      </div>
                    ))}
                    {flat.length === 0 && (
                      <p id={`${id}-emotes-empty`} className="px-1 py-2 text-xs text-textTertiary">
                        {emotePickerEmpty(mineFrom)}
                      </p>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>,
          host
        )}
    </>
  );
}
