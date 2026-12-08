import {
  type ClipboardEvent,
  type DragEvent,
  type FocusEvent,
  type HTMLAttributes,
  type KeyboardEvent,
  type PointerEvent,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState
} from 'react';

import {
  type ComposerHistory,
  type ComposerPiece,
  type ComposerSnap,
  deleteAround,
  emptyHistory,
  parseComposer,
  piecesKey,
  plainPaste,
  recordEdit,
  redoEdit,
  replaceText,
  snapOffset,
  undoEdit
} from '@/infra/composer-text';
import { composerEmoteIds, type Emote, useMyEmotes } from '@/infra/emotes';
import { composerSelection, EMOTE_NAME_ATTR, flatPieces, isComposerEmote, paintComposer, readComposer, selectComposer } from '@/shared-components/composer-dom';
import { Tooltip } from '@/shared-components/Tooltip';
import { cn } from '@/utils/cn';

export const MAX_COMPOSER_LINES = 6;

const EMOTE_IN_BOX = 'relative top-[0.35em] -mt-[0.6em] inline-block h-auto max-h-[1.375em] w-auto max-w-[1.375em] select-text rounded-emote align-baseline';
const TIP_DELAY_MS = 400;
const clock = () => performance.now();

export interface CaretSource {
  readonly selectionStart: number | null;
  readonly selectionEnd: number | null;
}

export interface CaretTarget {
  setSelectionRange: (start: number, end: number) => void;
}

export type ComposerElement = HTMLDivElement &
  CaretSource &
  CaretTarget & {
    readonly value: string;
    readonly form: HTMLFormElement | null;
    insertText: (text: string) => void;
  };

export interface ComposerChange {
  target: ComposerElement;
  currentTarget: ComposerElement;
}

export function isSendKey(e: KeyboardEvent<HTMLElement>): boolean {
  return e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229;
}

function px(value: string): number {
  const n = parseFloat(value);
  return Number.isFinite(n) ? n : 0;
}

export function fitComposer(el: HTMLElement, atEnd: boolean) {
  const top = el.scrollTop;
  el.style.height = '';
  el.style.paddingTop = '';
  el.style.paddingBottom = '';
  el.style.overflowY = '';
  const cs = getComputedStyle(el);
  const min = px(cs.minHeight);
  const padTop = px(cs.paddingTop);
  const padBottom = px(cs.paddingBottom);
  const border = px(cs.borderTopWidth) + px(cs.borderBottomWidth);
  const line = px(cs.lineHeight) || px(cs.fontSize) * 1.2;
  el.style.minHeight = '0';
  el.style.height = '0px';
  const natural = el.scrollHeight + border;
  el.style.minHeight = '';
  const max = line * MAX_COMPOSER_LINES + padTop + padBottom + border;
  el.toggleAttribute('data-multi', natural > line + padTop + padBottom + border + 1);
  if (natural < min) {
    const extra = (min - natural) / 2;
    el.style.paddingTop = `${padTop + extra}px`;
    el.style.paddingBottom = `${padBottom + extra}px`;
    el.style.height = `${min}px`;
    el.style.overflowY = 'hidden';
  } else {
    el.style.height = `${Math.min(natural, max)}px`;
    el.style.overflowY = natural > max + 0.5 ? 'auto' : 'hidden';
  }
  el.scrollTop = atEnd ? el.scrollHeight : top;
}

type Props = Omit<HTMLAttributes<HTMLDivElement>, 'onChange' | 'onSelect' | 'onKeyDown' | 'children' | 'placeholder' | 'contentEditable' | 'defaultValue'> & {
  ref: RefObject<ComposerElement | null>;
  value: string;
  onChange: (e: ComposerChange) => void;
  onKeyDown?: (e: KeyboardEvent<ComposerElement>) => void;
  onSelect?: (e: { currentTarget: CaretSource }) => void;
  placeholder?: string;
  maxLength?: number;
  disabled?: boolean;
  autoComplete?: string;
};

interface Tip {
  name: string;
  group: string | null;
  left: number;
  top: number;
  width: number;
  height: number;
  fixed: boolean;
}

function tipBox(img: HTMLImageElement, el: HTMLElement): Omit<Tip, 'name' | 'group'> {
  const r = img.getBoundingClientRect();
  const parent = el.offsetParent;
  if (!(parent instanceof HTMLElement)) return { left: r.left, top: r.top, width: r.width, height: r.height, fixed: true };
  const p = parent.getBoundingClientRect();
  return {
    left: r.left - p.left - parent.clientLeft + parent.scrollLeft,
    top: r.top - p.top - parent.clientTop + parent.scrollTop,
    width: r.width,
    height: r.height,
    fixed: false
  };
}

export function ChatTextBox({
  ref,
  value,
  onChange,
  onKeyDown,
  onSelect,
  onBlur,
  onFocus,
  placeholder,
  maxLength,
  disabled = false,
  autoComplete: _autoComplete,
  className,
  ...rest
}: Props) {
  const mine = useMyEmotes();
  const ids = composerEmoteIds(mine);
  const idsKey = [...ids].map(([n, id]) => `${n}=${id}`).join(',');
  const box = useRef<HTMLDivElement | null>(null);
  const shown = useRef<string | null>(null);
  const shownKey = useRef('');
  const live = useRef({ value, ids, mine, maxLength, onChange, onSelect });
  const sel = useRef<{ start: number; end: number }>({ start: value.length, end: value.length });
  const pending = useRef<{ start: number; end: number } | null>(null);
  const composing = useRef(false);
  const history = useRef<ComposerHistory>(emptyHistory());
  const [tip, setTip] = useState<Tip | null>(null);
  const tipWait = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pointing = useRef(false);
  const disabledNow = useRef(disabled);
  useLayoutEffect(() => {
    live.current = { value, ids, mine, maxLength, onChange, onSelect };
    disabledNow.current = disabled;
  });

  const current = (): string => shown.current ?? live.current.value;

  const selection = (): { start: number; end: number } => {
    const el = box.current;
    const now = el ? composerSelection(el) : null;
    return now ?? sel.current;
  };

  const paint = (text: string, pieces: ComposerPiece[]) => {
    const el = box.current;
    if (!el) return;
    paintComposer(el, pieces, text, EMOTE_IN_BOX);
    shown.current = text;
    shownKey.current = piecesKey(pieces);
    el.toggleAttribute('data-empty', text === '');
  };

  const place = (start: number, end = start) => {
    const el = box.current;
    if (!el) return;
    sel.current = { start, end };
    if (el.ownerDocument.activeElement === el) selectComposer(el, start, end);
  };

  const emit = () => {
    const el = box.current as ComposerElement | null;
    if (!el) return;
    live.current.onChange({ target: el, currentTarget: el });
  };

  const commit = (text: string, pieces: ComposerPiece[]) => {
    shown.current = text;
    shownKey.current = piecesKey(pieces);
    box.current?.toggleAttribute('data-empty', text === '');
  };

  const apply = (snap: ComposerSnap, force: boolean) => {
    const before: ComposerSnap = { value: current(), ...sel.current };
    if (snap.value !== before.value) history.current = recordEdit(history.current, before, clock(), force);
    const pieces = parseComposer(snap.value, live.current.ids);
    paint(snap.value, pieces);
    place(snapOffset(pieces, snap.start), snapOffset(pieces, snap.end));
    if (snap.value !== before.value) emit();
    fit();
  };

  const replace = (text: string) => {
    const at = selection();
    apply(replaceText(current(), at.start, at.end, text, live.current.maxLength), true);
  };

  const fit = () => {
    const el = box.current;
    if (el) fitComposer(el, sel.current.end >= current().length);
  };

  const sync = () => {
    const el = box.current;
    if (!el || composing.current) return;
    const before = current();
    const beforeSel = sel.current;
    const read = composerSelection(el);
    const text = readComposer(el).text;
    const max = live.current.maxLength;
    if (max !== undefined && max >= 0 && text.length > max && text.length > before.length) {
      const pieces = parseComposer(before, live.current.ids);
      paint(before, pieces);
      place(beforeSel.start, beforeSel.end);
      return;
    }
    const pieces = parseComposer(text, live.current.ids);
    const flat = flatPieces(el, text);
    const at = read ?? { start: text.length, end: text.length };
    if (text !== before) history.current = recordEdit(history.current, { value: before, ...beforeSel }, clock());
    if (!flat || piecesKey(flat) !== piecesKey(pieces)) {
      paint(text, pieces);
      place(snapOffset(pieces, at.start), snapOffset(pieces, at.end));
    } else {
      commit(text, pieces);
      sel.current = at;
    }
    if (text !== before) emit();
    fit();
  };

  const step = (back: boolean) => {
    const at = selection();
    const text = current();
    const snap = back ? undoEdit(history.current, { value: text, ...at }) : redoEdit(history.current, { value: text, ...at });
    if (!snap) return;
    history.current = snap.history;
    const pieces = parseComposer(snap.snap.value, live.current.ids);
    paint(snap.snap.value, pieces);
    place(snapOffset(pieces, snap.snap.start), snapOffset(pieces, snap.snap.end));
    emit();
    fit();
  };

  const hideTip = () => {
    if (tipWait.current) clearTimeout(tipWait.current);
    tipWait.current = null;
    setTip(null);
  };

  useLayoutEffect(() => {
    const el = box.current as ComposerElement | null;
    if (!el) return;
    Object.defineProperties(el, {
      value: { configurable: true, get: () => current() },
      selectionStart: { configurable: true, get: () => selection().start },
      selectionEnd: { configurable: true, get: () => selection().end },
      form: { configurable: true, get: () => el.closest('form') },
      setSelectionRange: {
        configurable: true,
        value: (start: number, end: number) => {
          const pieces = parseComposer(current(), live.current.ids);
          const a = snapOffset(pieces, Math.min(start, current().length));
          const b = snapOffset(pieces, Math.min(end, current().length));
          sel.current = { start: a, end: b };
          if (el.ownerDocument.activeElement === el) selectComposer(el, a, b);
          else pending.current = { start: a, end: b };
        }
      },
      insertText: {
        configurable: true,
        value: (text: string) => {
          if (el.ownerDocument.activeElement !== el) {
            el.focus({ preventScroll: true });
            selectComposer(el, sel.current.start, sel.current.end);
          }
          replace(text);
        }
      }
    });
    ref.current = el;
    return () => {
      if (ref.current === el) ref.current = null;
    };
  }, [ref]);

  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const pieces = parseComposer(value, ids);
    const key = piecesKey(pieces);
    if (value === shown.current && key === shownKey.current) {
      fit();
      return;
    }
    if (composing.current && shown.current !== null) return;
    const focused = el.ownerDocument.activeElement === el;
    const same = value === shown.current;
    const old = sel.current;
    if (shown.current !== null && !same) history.current = value === '' ? emptyHistory() : recordEdit(history.current, { value: shown.current, ...old }, clock(), true);
    paint(value, pieces);
    const want = pending.current ?? (same ? old : { start: value.length, end: value.length });
    pending.current = null;
    sel.current = { start: snapOffset(pieces, Math.min(want.start, value.length)), end: snapOffset(pieces, Math.min(want.end, value.length)) };
    if (focused) selectComposer(el, sel.current.start, sel.current.end);
    fit();
  }, [value, idsKey]);

  useEffect(() => {
    const el = box.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    let width = el.clientWidth;
    const watch = new ResizeObserver(() => {
      if (el.clientWidth === width) return;
      width = el.clientWidth;
      fit();
    });
    watch.observe(el);
    return () => watch.disconnect();
  }, []);

  useEffect(() => {
    const el = box.current as ComposerElement | null;
    if (!el) return;
    const doc = el.ownerDocument;
    const changed = () => {
      if (doc.activeElement !== el) return;
      const at = composerSelection(el);
      if (!at) return;
      sel.current = at;
      live.current.onSelect?.({ currentTarget: el });
    };
    const before = (e: InputEvent) => {
      const type = e.inputType;
      if (type.startsWith('format')) {
        e.preventDefault();
        return;
      }
      if (type === 'historyUndo' || type === 'historyRedo') {
        e.preventDefault();
        step(type === 'historyUndo');
        return;
      }
      if (e.isComposing || !e.cancelable) return;
      if (type === 'insertLineBreak' || type === 'insertParagraph') {
        e.preventDefault();
        replace('\n');
        return;
      }
      if (type === 'insertFromPaste' || type === 'insertFromDrop' || type === 'insertFromYank') {
        const text = e.dataTransfer?.getData('text/plain') ?? e.data;
        if (text === null || text === undefined) return;
        e.preventDefault();
        replace(plainPaste(text));
        return;
      }
      if (type === 'deleteContentBackward' || type === 'deleteContentForward') {
        const at = selection();
        if (at.start !== at.end) return;
        const text = current();
        const snap = deleteAround(parseComposer(text, live.current.ids), text, at.start, type === 'deleteContentBackward');
        if (!snap) return;
        e.preventDefault();
        apply(snap, true);
      }
    };
    const input = (e: Event) => {
      hideTip();
      if ((e as InputEvent).isComposing || composing.current) {
        const text = readComposer(el).text;
        if (text === current()) return;
        shown.current = text;
        el.toggleAttribute('data-empty', text === '');
        const at = composerSelection(el);
        if (at) sel.current = at;
        emit();
        fit();
        return;
      }
      sync();
    };
    const start = () => {
      composing.current = true;
      hideTip();
    };
    const end = () => {
      composing.current = false;
      setTimeout(sync, 0);
    };
    const tap = (e: MouseEvent) => {
      const inside = e.target instanceof Node && el.contains(e.target);
      if (!inside && e.target instanceof Element && e.target.closest('button, a, input, textarea, [contenteditable="true"]')) return;
      e.preventDefault();
      if (inside || disabledNow.current) return;
      el.focus();
      selectComposer(el, current().length, current().length);
    };
    const label = el.closest('label');
    doc.addEventListener('selectionchange', changed);
    el.addEventListener('beforeinput', before);
    el.addEventListener('input', input);
    el.addEventListener('compositionstart', start);
    el.addEventListener('compositionend', end);
    label?.addEventListener('click', tap);
    return () => {
      doc.removeEventListener('selectionchange', changed);
      el.removeEventListener('beforeinput', before);
      el.removeEventListener('input', input);
      el.removeEventListener('compositionstart', start);
      el.removeEventListener('compositionend', end);
      label?.removeEventListener('click', tap);
    };
  }, []);

  useEffect(
    () => () => {
      if (tipWait.current) clearTimeout(tipWait.current);
    },
    []
  );

  function keyDown(e: KeyboardEvent<HTMLDivElement>) {
    hideTip();
    onKeyDown?.(e as KeyboardEvent<ComposerElement>);
    if (e.defaultPrevented || e.nativeEvent.isComposing) return;
    const mod = e.metaKey || e.ctrlKey;
    const key = e.key.toLowerCase();
    if (mod && !e.altKey && (key === 'z' || (key === 'y' && e.ctrlKey && !e.metaKey))) {
      e.preventDefault();
      step(key === 'z' && !e.shiftKey);
      return;
    }
    if (mod && !e.altKey && ['b', 'i', 'u'].includes(key)) {
      e.preventDefault();
      return;
    }
    if (e.key === 'Enter' && e.keyCode !== 229) {
      e.preventDefault();
      replace('\n');
    }
  }

  function copy(e: ClipboardEvent<HTMLDivElement>, cut: boolean) {
    const at = selection();
    if (at.start === at.end) return;
    e.preventDefault();
    e.clipboardData.setData('text/plain', current().slice(at.start, at.end));
    if (cut && !disabled) apply(replaceText(current(), at.start, at.end, ''), true);
  }

  function paste(e: ClipboardEvent<HTMLDivElement>) {
    if (e.clipboardData.files.length > 0 || [...e.clipboardData.items].some((i) => i.kind === 'file')) return;
    e.preventDefault();
    replace(plainPaste(e.clipboardData.getData('text/plain')));
  }

  function drop(e: DragEvent<HTMLDivElement>) {
    if (e.dataTransfer.files.length > 0 || [...e.dataTransfer.items].some((i) => i.kind === 'file')) return;
    e.preventDefault();
    const text = e.dataTransfer.getData('text/plain');
    if (!text) return;
    const el = box.current;
    el?.focus({ preventScroll: true });
    replace(plainPaste(text));
  }

  function over(e: PointerEvent<HTMLDivElement>) {
    const img = e.target;
    if (e.pointerType === 'touch' || !isComposerEmote(img as Node)) return;
    const el = box.current;
    if (!el) return;
    if (tipWait.current) clearTimeout(tipWait.current);
    tipWait.current = setTimeout(() => {
      tipWait.current = null;
      const name = (img as HTMLImageElement).getAttribute(EMOTE_NAME_ATTR) ?? '';
      const id = (img as HTMLImageElement).getAttribute('data-emote');
      const info: Emote | undefined = live.current.mine.find((m) => m.id === id);
      if (!(img as HTMLImageElement).isConnected) return;
      setTip({ name, group: info?.group ?? null, ...tipBox(img as HTMLImageElement, el) });
    }, TIP_DELAY_MS);
  }

  function out(e: PointerEvent<HTMLDivElement>) {
    if (isComposerEmote(e.target as Node)) hideTip();
  }

  return (
    <>
      <div
        ref={box}
        role="textbox"
        aria-multiline="true"
        aria-placeholder={placeholder}
        aria-disabled={disabled || undefined}
        data-placeholder={placeholder}
        data-composer=""
        contentEditable={disabled ? false : true}
        suppressContentEditableWarning
        spellCheck
        translate="no"
        {...rest}
        onKeyDown={keyDown}
        onCopy={(e) => copy(e, false)}
        onCut={(e) => copy(e, true)}
        onPaste={paste}
        onDrop={drop}
        onPointerOver={over}
        onPointerOut={out}
        onPointerDown={() => {
          pointing.current = true;
        }}
        onFocus={(e: FocusEvent<HTMLDivElement>) => {
          const el = box.current;
          const want = pending.current;
          pending.current = null;
          if (el && (want || !pointing.current)) selectComposer(el, (want ?? sel.current).start, (want ?? sel.current).end);
          pointing.current = false;
          onFocus?.(e);
        }}
        onBlur={(e: FocusEvent<HTMLDivElement>) => {
          hideTip();
          onBlur?.(e);
        }}
        className={cn(
          'block cursor-text overflow-hidden whitespace-pre-wrap break-words outline-none aria-disabled:cursor-default aria-disabled:opacity-40',
          'data-[empty]:before:pointer-events-none data-[empty]:before:absolute data-[empty]:before:text-textTertiary data-[empty]:before:content-[attr(data-placeholder)]',
          className,
          'data-[multi]:rounded-card'
        )}
      />
      {tip && (
        <Tooltip
          open
          content={
            <span className="flex flex-col items-center">
              <span className="font-semibold">:{tip.name}:</span>
              {tip.group && <span className="text-textTertiary">from {tip.group}</span>}
            </span>
          }
        >
          <span
            aria-hidden
            className={cn('pointer-events-none', tip.fixed ? 'fixed' : 'absolute')}
            style={{ left: tip.left, top: tip.top, width: tip.width, height: tip.height }}
          />
        </Tooltip>
      )}
    </>
  );
}
