import { RiAddLine, RiDeleteBinLine, RiEqualizerLine, RiFileCopyLine, RiSettings3Line, RiSubtractLine } from '@remixicon/react';
import { type ChangeEvent, type ReactNode, type RefObject, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import {
  ACCENTS,
  type AboutBlock,
  ALIGNS,
  type BlockKind,
  type ColorKey,
  FILLS,
  FONT_WORD,
  FONTS,
  type FileKind,
  ITEMS_MAX,
  LABEL_MAX,
  WANTS,
  cleanLink,
  fileSrc
} from '@/infra/about-blocks';
import { Button } from '@/shared-components/Button';
import { INPUT } from '@/shared-components/input';
import { Segmented } from '@/shared-components/Segmented';
import { Select } from '@/shared-components/Select';
import { uploadBusy, type UploadState } from '@/infra/upload';
import { Tooltip } from '@/shared-components/Tooltip';
import { UploadProgress } from '@/shared-components/UploadProgress';
import { cn } from '@/utils/cn';

import { ColorChip, ColorPick, RAINBOW } from './ColorPick';

export const TOOL =
  'flex size-7 max-md:size-11 items-center justify-center rounded-control border border-primaryStroke bg-backgroundSecondary text-textSecondary transition-colors hover:border-primaryBlue hover:text-textPrimary disabled:opacity-40 disabled:hover:border-primaryStroke';

const ACCEPT: Record<FileKind, string> = { image: 'image/*', video: 'video/mp4,video/webm', sound: 'audio/*' };
const FILE_WORD: Record<FileKind, string> = { image: 'picture', video: 'clip', sound: 'sound' };
const ROW = 'grid grid-cols-[3rem_minmax(0,1fr)] items-center gap-2';
const KEY = 'text-xs text-textTertiary';
const SECTION = 'flex flex-col gap-2.5 border-t border-primaryStroke pt-2.5 first:border-t-0 first:pt-0';
const HEAD = 'text-xs font-semibold text-textSecondary';
const SMALL_INPUT = cn(INPUT, 'py-1 text-sm');
const ICON_BUTTON =
  'flex size-7 shrink-0 items-center justify-center rounded-control border border-primaryStroke bg-backgroundSecondary text-textSecondary transition-colors hover:border-primaryBlue hover:text-textPrimary disabled:opacity-40 disabled:hover:border-primaryStroke';

const FALLBACK: Record<ColorKey, string> = {
  accent: '#5b3ea6',
  paint: '#1b1b24',
  ink: '#ffffff',
  edge: '#3a3a4a',
  tint: '#4f8bff',
  from: '#0d1530',
  to: '#2d2140'
};
const COLOR_WORD: Record<ColorKey, string> = { accent: 'accent', paint: 'fill', ink: 'text', edge: 'border', tint: 'link', from: 'from', to: 'to' };
const LINKY: ReadonlySet<BlockKind> = new Set(['text', 'panel', 'buttons', 'schedule', 'quote']);
const MORE: ReadonlySet<BlockKind> = new Set(['panel', 'clip', 'sound', 'stats', 'gallery']);

type Tool = 'settings' | 'more';
const TOOL_ICON: Record<Tool, ReactNode> = {
  settings: <RiSettings3Line size={14} aria-hidden />,
  more: <RiEqualizerLine size={14} aria-hidden />
};

const MARGIN = 8;
const GAP = 4;
const SHORTEST = 160;
const FOCUSABLE = 'button:not(:disabled):not([tabindex="-1"]), input, textarea, [tabindex="0"]';

export type Upload = (kind: FileKind, file: File, key?: string) => Promise<number | null>;
export type Size = { w: number; h: number; maxW: number; maxH: number };

function Stepper({ id, word, value, max, onChange }: { id: string; word: string; value: number; max: number; onChange: (n: number) => void }) {
  return (
    <div className="flex items-center gap-1">
      <Tooltip content={`less ${word}`}>
        <button
          id={`${id}-less`}
          type="button"
          aria-label={`less ${word}`}
          disabled={value <= 1}
          onClick={() => onChange(value - 1)}
          className={cn(ICON_BUTTON, 'active:scale-[0.97]')}
        >
          <RiSubtractLine size={14} aria-hidden />
        </button>
      </Tooltip>
      <span id={id} aria-label={word} className="min-w-7 text-center text-sm tabular-nums text-textPrimary">
        {value}
      </span>
      <Tooltip content={`more ${word}`}>
        <button
          id={`${id}-more`}
          type="button"
          aria-label={`more ${word}`}
          disabled={value >= max}
          onClick={() => onChange(value + 1)}
          className={cn(ICON_BUTTON, 'active:scale-[0.97]')}
        >
          <RiAddLine size={14} aria-hidden />
        </button>
      </Tooltip>
    </div>
  );
}

function Row({ label, htmlFor, children }: { label: string; htmlFor?: string; children: ReactNode }) {
  return (
    <div className={ROW}>
      {htmlFor ? (
        <label htmlFor={htmlFor} className={KEY}>
          {label}
        </label>
      ) : (
        <span className={KEY}>{label}</span>
      )}
      <div className="min-w-0">{children}</div>
    </div>
  );
}

function LinkInput({ id, value, onChange, label = 'link' }: { id: string; value: string; onChange: (v: string) => void; label?: string }) {
  const bad = cleanLink(value) === null;
  return (
    <div className="flex flex-col gap-1">
      <input
        id={id}
        aria-label={label}
        aria-invalid={bad || undefined}
        value={value}
        maxLength={500}
        placeholder="link"
        onChange={(e) => onChange(e.target.value)}
        className={cn(SMALL_INPUT, bad && 'border-decrease focus:border-decrease')}
      />
      {bad && <span className="text-xs text-decrease">needs to be an http or https address</span>}
    </div>
  );
}

function FilePick({
  id,
  name,
  kind,
  value,
  upload = null,
  onPick,
  onClear
}: {
  id: string;
  name: string;
  kind: FileKind;
  value: number;
  upload?: UploadState | null;
  onPick: (file: File) => void;
  onClear: () => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  const onFile = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (file) onPick(file);
  };
  const thumb = kind === 'image' && (value > 0 || uploadBusy(upload));
  return (
    <div className="flex items-center gap-2">
      {thumb && (
        <UploadProgress kind="bucket" round="control" state={upload} onRetry={() => ref.current?.click()} className="size-7 shrink-0">
          {value > 0 ? (
            <img src={fileSrc(name, value)} alt="" className="size-7 shrink-0 rounded-control border border-primaryStroke object-cover" />
          ) : (
            <span className="block size-7 rounded-control border border-primaryStroke" />
          )}
        </UploadProgress>
      )}
      <Button id={id} size="sm" className="px-2 py-1 text-xs max-md:min-h-0" onClick={() => ref.current?.click()}>
        {value > 0 ? `replace ${FILE_WORD[kind]}` : `add ${FILE_WORD[kind]}`}
      </Button>
      {value > 0 && (
        <Tooltip content={`remove the ${FILE_WORD[kind]}`}>
          <button id={`${id}-clear`} type="button" aria-label={`remove the ${FILE_WORD[kind]}`} onClick={onClear} className={ICON_BUTTON}>
            <RiDeleteBinLine size={14} aria-hidden />
          </button>
        </Tooltip>
      )}
      <input ref={ref} type="file" accept={ACCEPT[kind]} className="hidden" onChange={onFile} />
    </div>
  );
}

function ToolPop({
  tool,
  anchor,
  host,
  onClose,
  children
}: {
  tool: Tool;
  anchor: RefObject<HTMLButtonElement | null>;
  host: HTMLElement;
  onClose: (back: boolean) => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  useLayoutEffect(() => {
    close.current = onClose;
  });

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const place = () => {
      const a = anchor.current?.getBoundingClientRect();
      if (!a) return;
      const view = document.documentElement;
      const vw = view.clientWidth;
      const vh = view.clientHeight;
      const w = el.offsetWidth;
      const all = el.scrollHeight + el.offsetHeight - el.clientHeight;
      const under = vh - MARGIN - GAP - a.bottom;
      const over = a.top - GAP - MARGIN;
      const below = all <= under || under >= over;
      const height = Math.max(0, Math.min(all, vh - 2 * MARGIN, Math.max(SHORTEST, below ? under : over)));
      const top = below ? a.bottom + GAP : a.top - GAP - height;
      el.style.maxHeight = `${height}px`;
      el.style.left = `${Math.max(MARGIN, Math.min(a.right - w, vw - w - MARGIN))}px`;
      el.style.top = `${Math.max(MARGIN, Math.min(top, vh - height - MARGIN))}px`;
    };
    let frame = 0;
    const later = () => {
      window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(place);
    };
    const follows = (e: Event) => {
      if (e.target !== el) place();
    };
    place();
    const sized = new ResizeObserver(later);
    const watch = () => {
      sized.observe(el);
      for (const child of el.children) sized.observe(child);
    };
    watch();
    const grown = new MutationObserver(() => {
      watch();
      later();
    });
    grown.observe(el, { childList: true, subtree: true });
    window.addEventListener('scroll', follows, true);
    window.addEventListener('resize', place);
    return () => {
      window.cancelAnimationFrame(frame);
      sized.disconnect();
      grown.disconnect();
      window.removeEventListener('scroll', follows, true);
      window.removeEventListener('resize', place);
    };
  }, [anchor]);

  useEffect(() => {
    ref.current?.querySelector<HTMLElement>(FOCUSABLE)?.focus({ preventScroll: true });
    const outside = (e: PointerEvent) => {
      const t = e.target;
      if (t instanceof Element && (ref.current?.contains(t) || anchor.current?.contains(t) || t.closest('[role=listbox]'))) return;
      close.current(false);
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      e.preventDefault();
      close.current(true);
    };
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('keydown', escape);
    };
  }, [anchor]);

  return createPortal(
    <div
      ref={ref}
      id={`about-pop-${tool}`}
      role="dialog"
      aria-label={tool}
      data-tool-pop=""
      className="fixed left-0 top-0 z-[60] flex w-64 max-w-[calc(100vw-16px)] flex-col gap-2.5 overflow-y-auto overscroll-contain rounded-card border border-primaryStroke bg-backgroundSecondary p-2.5 text-textPrimary"
    >
      {children}
    </div>,
    host
  );
}

export function BlockTools({
  block: b,
  name,
  onPatch,
  upload,
  uploads,
  size,
  onDuplicate
}: {
  block: AboutBlock;
  name: string;
  onPatch: (part: Partial<AboutBlock>) => void;
  upload: Upload;
  uploads: Readonly<Record<string, UploadState>>;
  size?: Size;
  onDuplicate?: () => void;
}) {
  const [open, setOpen] = useState<Tool | null>(null);
  const [host, setHost] = useState<HTMLElement | null>(null);
  const anchor = useRef<HTMLButtonElement | null>(null);
  const [busy, setBusy] = useState('');
  const [color, setColor] = useState<ColorKey | null>(null);
  const wants = WANTS[b.kind];
  const tools: Tool[] = ['settings'];
  if (MORE.has(b.kind)) tools.push('more');

  const id = (part: string) => `about-set-${part}`;
  const preset = (ACCENTS as readonly string[]).includes(b.accent);
  const toggle = (key: ColorKey) => setColor((now) => (now === key ? null : key));
  const picker = (keys: readonly ColorKey[]) =>
    color && keys.includes(color) ? (
      <ColorPick
        key={color}
        id={id(`color-${color}`)}
        label={COLOR_WORD[color]}
        value={b[color] ?? ''}
        fallback={FALLBACK[color]}
        onChange={(hex) => onPatch({ [color]: hex })}
      />
    ) : null;
  const shown: ColorKey[] = [];
  if (b.fill === 'card' || (b.kind === 'panel' && b.fill !== 'none')) shown.push('paint');
  shown.push('ink');
  if (b.fill !== 'none' || b.kind === 'divider') shown.push('edge');
  if (LINKY.has(b.kind)) shown.push('tint');
  const key = (slot: string) => `${b.id}:${slot}`;
  const send = async (kind: FileKind, file: File, slot: string, done: (fileId: number) => void) => {
    if (kind === 'image') {
      const saved = await upload(kind, file, key(slot));
      if (saved !== null) done(saved);
      return;
    }
    setBusy(`uploading ${FILE_WORD[kind]}…`);
    try {
      const saved = await upload(kind, file);
      if (saved !== null) done(saved);
      setBusy('');
    } catch (err: unknown) {
      setBusy(err instanceof Error ? err.message : 'could not upload');
    }
  };
  const setItem = (i: number, part: Partial<AboutBlock['items'][number]>) => onPatch({ items: b.items.map((item, j) => (j === i ? { ...item, ...part } : item)) });
  const close = (back: boolean) => {
    setOpen(null);
    if (back) anchor.current?.focus();
  };
  const status = busy && (
    <p role="status" className="text-xs text-textTertiary">
      {busy}
    </p>
  );

  const style = (
    <>
      {b.kind !== 'divider' && (
        <div className="flex flex-col gap-1">
          <span className={KEY}>fill</span>
          <Segmented
            id={id('fill')}
            label="fill"
            value={b.fill}
            options={FILLS.map((f) => ({ value: f, label: f }))}
            onChange={(fill) => onPatch({ fill })}
            className="w-full [&>button]:px-1"
          />
        </div>
      )}
      {b.fill === 'image' && (
        <Row label="bg">
          <FilePick
            id={id('bg')}
            name={name}
            kind="image"
            value={b.bg}
            upload={uploads[key('bg')]}
            onPick={(f) => void send('image', f, 'bg', (bg) => onPatch({ bg }))}
            onClear={() => onPatch({ bg: 0 })}
          />
        </Row>
      )}
      <Row label="accent">
        <div role="radiogroup" aria-label="accent" className="flex flex-wrap gap-1.5">
          {ACCENTS.map((c) => {
            const on = b.accent === c;
            const word = c || 'default';
            return (
              <Tooltip key={word} content={word}>
                <button
                  id={id(`accent-${c.slice(1) || 'none'}`)}
                  type="button"
                  role="radio"
                  aria-checked={on}
                  aria-label={word}
                  onClick={() => {
                    onPatch({ accent: c });
                    if (color === 'accent') setColor(null);
                  }}
                  style={{ backgroundColor: c || undefined }}
                  className={cn(
                    'size-5 rounded-control border-2 outline-offset-1',
                    c ? 'border-transparent' : 'border-secondaryStroke bg-background',
                    on && 'outline outline-2 outline-textPrimary'
                  )}
                />
              </Tooltip>
            );
          })}
          <Tooltip content={!preset ? `custom ${b.accent}` : 'custom'}>
            <button
              id={id('accent-custom')}
              type="button"
              role="radio"
              aria-checked={!preset}
              aria-expanded={color === 'accent'}
              aria-label="custom"
              onClick={() => toggle('accent')}
              style={{ backgroundColor: !preset ? b.accent : undefined, backgroundImage: preset ? RAINBOW : undefined }}
              className={cn(
                'size-5 rounded-control border-2 border-transparent outline-offset-1',
                (!preset || color === 'accent') && 'outline outline-2 outline-textPrimary'
              )}
            />
          </Tooltip>
        </div>
      </Row>
      {picker(['accent'])}
      <Row label="colors">
        <div className="flex flex-wrap gap-1">
          {shown.map((key) => (
            <ColorChip key={key} id={id(`color-${key}-chip`)} word={COLOR_WORD[key]} value={b[key] ?? ''} open={color === key} onClick={() => toggle(key)} />
          ))}
        </div>
      </Row>
      {picker(shown)}
      {b.fill === 'accent' && (
        <>
          <Row label="gradient">
            <div className="flex flex-wrap gap-1">
              {(['from', 'to'] as const).map((key) => (
                <ColorChip key={key} id={id(`color-${key}-chip`)} word={COLOR_WORD[key]} value={b[key] ?? ''} open={color === key} onClick={() => toggle(key)} />
              ))}
            </div>
          </Row>
          {picker(['from', 'to'])}
        </>
      )}
      <Row label="font">
        <Select
          id={id('font')}
          label="font"
          value={b.font}
          options={FONTS.map((f) => ({ value: f, label: FONT_WORD[f] }))}
          onChange={(font) => onPatch({ font })}
          className="w-full text-sm"
        />
      </Row>
      <Row label="align">
        <Segmented
          id={id('align')}
          label="align"
          value={b.align}
          options={ALIGNS.map((a) => ({ value: a, label: a }))}
          onChange={(align) => onPatch({ align })}
          className="w-full"
        />
      </Row>
      {status}
    </>
  );

  const settings = (
    <>
      {wants.href && (
        <section aria-label="link" className={SECTION}>
          <h3 className={HEAD}>link</h3>
          <Row label="link" htmlFor={id('href')}>
            <LinkInput id={id('href')} value={b.href} onChange={(href) => onPatch({ href })} />
          </Row>
        </section>
      )}
      {size && (
        <section aria-label="size" className={SECTION}>
          <h3 className={HEAD}>size</h3>
          <Row label="width">
            <Stepper id={id('w')} word="width" value={b.w} max={size.maxW} onChange={(w) => onPatch({ w })} />
          </Row>
          <Row label="height">
            <Stepper id={id('h')} word="height" value={b.h} max={size.maxH} onChange={(h) => onPatch({ h })} />
          </Row>
        </section>
      )}
      <section aria-label="style" className={SECTION}>
        <h3 className={HEAD}>style</h3>
        {style}
      </section>
      {onDuplicate && (
        <div className={SECTION}>
          <Button
            id="about-duplicate"
            size="sm"
            className="w-full gap-1.5"
            onClick={() => {
              close(false);
              onDuplicate();
            }}
          >
            <RiFileCopyLine size={14} aria-hidden />
            duplicate
          </Button>
        </div>
      )}
    </>
  );

  const more = (
    <>
      {wants.file && (
        <Row label={FILE_WORD[wants.file]}>
          <FilePick
            id={id('file')}
            name={name}
            kind={wants.file}
            value={b.file}
            upload={uploads[key('file')]}
            onPick={(f) => void send(wants.file ?? 'image', f, 'file', (file) => onPatch({ file }))}
            onClear={() => onPatch({ file: 0 })}
          />
        </Row>
      )}
      {wants.button && (
        <>
          <Row label="button" htmlFor={id('label')}>
            <input
              id={id('label')}
              value={b.label}
              maxLength={LABEL_MAX}
              placeholder="label"
              onChange={(e) => onPatch({ label: e.target.value })}
              className={SMALL_INPUT}
            />
          </Row>
          {b.label && (
            <Row label="goes to" htmlFor={id('link')}>
              <LinkInput id={id('link')} label="button link" value={b.link} onChange={(next) => onPatch({ link: next })} />
            </Row>
          )}
        </>
      )}
      {b.kind === 'stats' && (
        <Row label="socials">
          <Segmented
            id={id('socials')}
            label="show socials"
            value={b.socials ? 'on' : 'off'}
            options={[
              { value: 'on', label: 'show' },
              { value: 'off', label: 'hide' }
            ]}
            onChange={(v) => onPatch({ socials: v === 'on' })}
            className="w-full"
          />
        </Row>
      )}
      {b.kind === 'gallery' && (
        <div className="flex flex-col gap-2">
          {b.items.map((item, i) => (
            <div key={i} id={id(`item-${i}`)} className="flex flex-col gap-1.5 rounded-card border border-primaryStroke p-2">
              <div className="flex items-center gap-1.5">
                <input
                  id={id(`item-${i}-label`)}
                  aria-label={`item ${i + 1} label`}
                  value={item.label}
                  maxLength={LABEL_MAX}
                  placeholder="label"
                  onChange={(e) => setItem(i, { label: e.target.value })}
                  className={SMALL_INPUT}
                />
                <Tooltip content="remove">
                  <button
                    id={id(`item-${i}-remove`)}
                    type="button"
                    aria-label={`remove item ${i + 1}`}
                    onClick={() => onPatch({ items: b.items.filter((_, j) => j !== i) })}
                    className={ICON_BUTTON}
                  >
                    <RiDeleteBinLine size={14} aria-hidden />
                  </button>
                </Tooltip>
              </div>
              <LinkInput id={id(`item-${i}-href`)} label={`item ${i + 1} link`} value={item.href} onChange={(href) => setItem(i, { href })} />
              <FilePick
                id={id(`item-${i}-file`)}
                name={name}
                kind="image"
                value={item.file}
                upload={uploads[key(`item-${i}`)]}
                onPick={(f) => void send('image', f, `item-${i}`, (file) => setItem(i, { file }))}
                onClear={() => setItem(i, { file: 0 })}
              />
            </div>
          ))}
          {b.items.length < ITEMS_MAX && (
            <Button
              id={id('item-add')}
              size="sm"
              className="gap-1 self-start px-2 py-1 text-xs max-md:min-h-0"
              onClick={() => onPatch({ items: [...b.items, { file: 0, label: '', href: '' }] })}
            >
              <RiAddLine size={14} aria-hidden />
              add a tile
            </Button>
          )}
        </div>
      )}
      {status}
    </>
  );

  const body: Record<Tool, ReactNode> = { settings, more };

  return (
    <>
      {tools.map((tool) => {
        const on = open === tool;
        return (
          <Tooltip key={tool} content={on ? null : tool}>
            <button
              id={`about-tool-${tool}`}
              type="button"
              aria-label={tool}
              aria-haspopup="dialog"
              aria-expanded={on}
              aria-controls={on ? `about-pop-${tool}` : undefined}
              onClick={(e) => {
                anchor.current = e.currentTarget;
                setHost(e.currentTarget.closest<HTMLElement>('dialog:modal') ?? document.body);
                setOpen(on ? null : tool);
              }}
              className={cn(TOOL, 'pointer-events-auto', on && 'border-primaryBlue text-primaryBlue')}
            >
              {TOOL_ICON[tool]}
            </button>
          </Tooltip>
        );
      })}
      {open && host && (
        <ToolPop key={open} tool={open} anchor={anchor} host={host} onClose={close}>
          {body[open]}
        </ToolPop>
      )}
    </>
  );
}
