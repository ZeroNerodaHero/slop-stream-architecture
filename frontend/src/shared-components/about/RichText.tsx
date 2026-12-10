import { useEffect, useLayoutEffect, useRef, useState } from 'react';

import { boldHeads, htmlToMarkdown, httpUrl, markdownToHtml, MD_MAX } from '@/infra/about-blocks';
import { cn } from '@/utils/cn';

import { toolState, type ToolState } from './format';
import { FormatTools, useLinkEdit } from './FormatTools';

export const RICH =
  'about-md flex flex-col gap-1.5 text-sm leading-relaxed text-textSecondary outline-none [overflow-wrap:anywhere] [&_a]:text-primaryBlue [&_b]:font-bold [&_b]:text-textPrimary [&_blockquote]:border-l-2 [&_blockquote]:border-primaryStroke [&_blockquote]:pl-3 [&_em]:italic [&_h2]:text-base [&_h2]:font-bold [&_h2]:text-textPrimary [&_h3]:text-sm [&_h3]:font-bold [&_h3]:text-textPrimary [&_i]:italic [&_ol]:list-decimal [&_ol]:pl-5 [&_s]:line-through [&_strong]:font-bold [&_strong]:text-textPrimary [&_u]:underline [&_ul]:list-disc [&_ul]:pl-5';

export const EMPTY_HINT = 'data-[empty]:before:pointer-events-none data-[empty]:before:opacity-50 data-[empty]:before:content-[attr(data-placeholder)]';

const NONE: ToolState = { bold: false, italic: false, list: false, link: false };

const LINE_MARKS: readonly [string, string, string?][] = [
  ['### ', 'formatBlock', '<h3>'],
  ['- ', 'insertUnorderedList'],
  ['* ', 'insertUnorderedList'],
  ['1. ', 'insertOrderedList']
];

const INLINE_MARKS: readonly [RegExp, (m: RegExpExecArray) => HTMLElement | null][] = [
  [/\*\*([^*\n]+)\*\*$/, (m) => wrapped('b', m[1] ?? '')],
  [/(?<![*\w])\*([^*\s][^*\n]*)\*$/, (m) => wrapped('i', m[1] ?? '')],
  [/(?<![_\w])_([^_\s][^_\n]*)_$/, (m) => wrapped('i', m[1] ?? '')],
  [
    /\[([^\]\n]+)\]\(([^)\s]+)\)$/,
    (m) => {
      const href = httpUrl(m[2] ?? '');
      if (!href) return null;
      const a = wrapped('a', m[1] ?? '');
      a.setAttribute('href', href);
      return a;
    }
  ]
];

function wrapped(tag: string, text: string): HTMLElement {
  const el = document.createElement(tag);
  el.textContent = text;
  return el;
}

function caretText(): [Text, number] | null {
  const s = window.getSelection();
  const node = s?.anchorNode;
  if (!s || !s.isCollapsed || !node || node.nodeType !== Node.TEXT_NODE) return null;
  return [node as Text, s.anchorOffset];
}

function lineShortcut(root: HTMLElement): boolean {
  const at = caretText();
  if (!at) return false;
  const [node, offset] = at;
  const block = node.parentElement?.closest<HTMLElement>('p,div,li,h2,h3');
  const host = block && block !== root && root.contains(block) ? block : root;
  const r = document.createRange();
  r.setStart(host, 0);
  r.setEnd(node, offset);
  const before = r.toString().replace(/\u00a0/g, ' ');
  const hit = LINE_MARKS.find(([mark]) => mark === before);
  if (!hit) return false;
  r.deleteContents();
  if (host !== root && !host.textContent) host.replaceChildren(document.createElement('br'));
  window.getSelection()?.collapse(host, 0);
  document.execCommand(hit[1], false, hit[2]);
  return true;
}

function inlineShortcut(boldOnly: boolean): boolean {
  const at = caretText();
  if (!at) return false;
  const [node, offset] = at;
  const before = node.data.slice(0, offset);
  for (const [re, make] of boldOnly ? INLINE_MARKS.slice(0, 1) : INLINE_MARKS) {
    const m = re.exec(before);
    if (!m) continue;
    const el = make(m);
    if (!el) continue;
    const r = document.createRange();
    r.setStart(node, m.index);
    r.setEnd(node, offset);
    r.deleteContents();
    r.insertNode(el);
    const gap = document.createTextNode('\u200b');
    el.after(gap);
    const s = window.getSelection();
    s?.collapse(gap, 1);
    return true;
  }
  return false;
}

type Spot = { x: number; y: number; min: number; max: number };

function FormatBar({
  spot,
  state,
  link,
  onChange,
  boldOnly
}: {
  spot: Spot;
  state: ToolState;
  link: ReturnType<typeof useLinkEdit>;
  onChange: () => void;
  boldOnly: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (!el.matches(':popover-open')) el.showPopover();
    const w = el.offsetWidth;
    el.style.left = `${Math.max(spot.min, Math.min(spot.x, spot.max - w))}px`;
    el.style.top = `${spot.y - el.offsetHeight - 6}px`;
  });
  return (
    <div
      ref={ref}
      id="about-format-bar"
      popover="manual"
      role="toolbar"
      aria-label="format"
      className="pointer-events-auto fixed inset-auto m-0 flex items-center rounded-control border border-secondaryStroke bg-background p-[3px] text-textPrimary"
    >
      <FormatTools state={state} big={false} link={link} onChange={onChange} boldOnly={boldOnly} />
    </div>
  );
}

export function RichText({
  id,
  md,
  label,
  placeholder,
  editable,
  bar,
  onChange,
  className,
  boldOnly = false
}: {
  id: string;
  md: string;
  label: string;
  placeholder: string;
  editable: boolean;
  bar: boolean;
  onChange: (md: string) => void;
  className?: string;
  boldOnly?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const last = useRef<string | null>(null);
  const [spot, setSpot] = useState<Spot | null>(null);
  const [state, setState] = useState<ToolState>(NONE);
  const emit = () => {
    const el = ref.current;
    if (!el) return;
    const next = htmlToMarkdown(el.innerHTML);
    if (next === last.current || next.length > MD_MAX) return;
    last.current = next;
    onChange(next);
  };
  const link = useLinkEdit(emit);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || last.current === md) return;
    last.current = md;
    el.innerHTML = markdownToHtml(boldOnly ? boldHeads(md) : md);
  }, [md, boldOnly]);

  useEffect(() => {
    const el = ref.current;
    if (!el || !editable) return;
    const cap = (e: InputEvent) => {
      if (!e.inputType.startsWith('insert')) return;
      const room = MD_MAX - (el.textContent ?? '').length + (window.getSelection()?.toString().length ?? 0);
      const data = e.data ?? '';
      if (room > 0 && data.length <= room) return;
      e.preventDefault();
      if (room > 0 && data) document.execCommand('insertText', false, data.slice(0, room));
    };
    el.addEventListener('beforeinput', cap);
    return () => el.removeEventListener('beforeinput', cap);
  }, [editable]);

  useEffect(() => {
    if (!editable) return;
    const track = () => {
      const el = ref.current;
      if (!el) return;
      if (document.activeElement?.closest('#about-format-bar')) return;
      const s = window.getSelection();
      const inside = s && s.rangeCount > 0 && el.contains(s.anchorNode);
      setState(inside ? toolState() : NONE);
      if (!bar || !inside || s.isCollapsed) {
        setSpot(null);
        return;
      }
      const r = s.getRangeAt(0);
      const rect = r.getClientRects()[0] ?? r.getBoundingClientRect();
      const box = (el.closest('[data-block]') ?? el).getBoundingClientRect();
      setSpot({ x: rect.left, y: rect.top, min: box.left, max: box.right });
    };
    document.addEventListener('selectionchange', track);
    return () => document.removeEventListener('selectionchange', track);
  }, [editable, bar]);

  return (
    <>
      <div
        ref={ref}
        id={id}
        data-rich=""
        role={editable ? 'textbox' : undefined}
        aria-multiline={editable || undefined}
        aria-label={label}
        contentEditable={editable || undefined}
        suppressContentEditableWarning
        data-placeholder={placeholder}
        data-empty={(editable || boldOnly) && !md.trim() ? '' : undefined}
        onFocus={() => document.execCommand('defaultParagraphSeparator', false, 'p')}
        onInput={(e) => {
          const native = e.nativeEvent as InputEvent;
          if (native.inputType === 'insertText' && native.data === ' ' && !boldOnly) lineShortcut(e.currentTarget);
          else if (native.inputType === 'insertText' && native.data && (boldOnly ? '*' : '*_)').includes(native.data)) inlineShortcut(boldOnly);
          emit();
        }}
        onKeyDown={(e) => {
          const mod = (e.metaKey || e.ctrlKey) && !e.altKey;
          const k = e.key.toLowerCase();
          if (mod && k === 'b') {
            e.preventDefault();
            document.execCommand('bold');
            emit();
            return;
          }
          if (boldOnly && mod && (k === 'i' || k === 'u' || k === 'k')) {
            e.preventDefault();
            return;
          }
          if (mod && k === 'k') {
            e.preventDefault();
            if (bar && spot) link.open();
          }
        }}
        onPaste={(e) => {
          e.preventDefault();
          const room = MD_MAX - (e.currentTarget.textContent ?? '').length;
          if (room <= 0) return;
          const html = e.clipboardData.getData('text/html');
          const text = e.clipboardData.getData('text/plain');
          if (html && !boldOnly) document.execCommand('insertHTML', false, markdownToHtml(htmlToMarkdown(html).slice(0, room)));
          else document.execCommand('insertText', false, text.slice(0, room));
        }}
        className={cn(RICH, EMPTY_HINT, editable && 'pointer-events-auto cursor-text select-text', className)}
      />
      {editable && bar && (spot || link.linking) && (
        <FormatBar spot={spot ?? { x: 0, y: 0, min: 0, max: 0 }} state={state} link={link} onChange={emit} boldOnly={boldOnly} />
      )}
    </>
  );
}
