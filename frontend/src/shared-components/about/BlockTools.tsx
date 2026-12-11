import {
  RiAlignCenter,
  RiAlignLeft,
  RiAlignRight,
  RiArrowDownSFill,
  RiArrowUpSFill,
  RiDeleteBinLine,
  RiErrorWarningLine,
  RiFileCopyLine,
  RiImageEditLine
} from '@remixicon/react';
import { type ChangeEvent, type KeyboardEvent, type ReactNode, useRef, useState } from 'react';

import { type AboutBlock, ALIGNS, type BlockKind, FONT_WORD, FONTS, RETIRED_KINDS, type FileKind, WANTS, cleanLink, fileSrc, isVideo } from '@/infra/about-blocks';
import { Button } from '@/shared-components/Button';
import { INPUT } from '@/shared-components/input';
import { TextNotice } from '@/shared-components/NoticeDialog';
import { Segmented } from '@/shared-components/Segmented';
import { Select } from '@/shared-components/Select';
import { uploadBusy, type UploadState } from '@/infra/upload';
import { Tooltip } from '@/shared-components/Tooltip';
import { UploadProgress } from '@/shared-components/UploadProgress';
import { cn } from '@/utils/cn';

import { ColorPick } from './ColorPick';

export const TOOL =
  'flex size-7 max-md:size-11 items-center justify-center rounded-control border border-primaryStroke bg-backgroundSecondary text-textSecondary transition-colors hover:border-primaryBlue hover:text-textPrimary disabled:opacity-40 disabled:hover:border-primaryStroke';

const ACCEPT: Record<FileKind, string> = { image: 'image/*', video: 'video/mp4,video/webm', sound: 'audio/*' };
const FILE_WORD: Record<FileKind, string> = { image: 'picture', video: 'clip', sound: 'sound' };
const ROW = 'grid grid-cols-[3rem_minmax(0,1fr)] items-center gap-2';
const KEY = 'text-xs text-textTertiary';
const SECTION = 'flex flex-col gap-2.5 border-t border-primaryStroke pt-2.5 first:border-t-0 first:pt-0';
const HEAD = 'text-xs font-semibold text-textSecondary';
const ICON_BUTTON =
  'flex size-7 shrink-0 items-center justify-center rounded-control border border-primaryStroke bg-backgroundSecondary text-textSecondary transition-colors hover:border-primaryBlue hover:text-textPrimary disabled:opacity-40 disabled:hover:border-primaryStroke';

type Chip = 'paint' | 'ink' | 'edge';
const FALLBACK: Record<Chip, string> = { paint: '#1b1b24', ink: '#ffffff', edge: '#3a3a4a' };
const COLOR_WORD: Record<Chip, string> = { paint: 'fill', ink: 'text', edge: 'border' };
const BARE: ReadonlySet<BlockKind> = new Set(['image', 'clip', 'divider']);
const FONT_LOOK: Record<AboutBlock['font'], string> = {
  geist: 'font-sans',
  mono: 'font-mono',
  serif: 'font-serif',
  display: 'font-sans font-extrabold tracking-wide'
};
const MORE: ReadonlySet<BlockKind> = new Set(['sound', 'stats']);
const UNSTYLED: ReadonlySet<BlockKind> = new Set(['image']);
const ALIGN_ICON: Record<AboutBlock['align'], ReactNode> = {
  left: <RiAlignLeft size={15} aria-hidden />,
  center: <RiAlignCenter size={15} aria-hidden />,
  right: <RiAlignRight size={15} aria-hidden />
};
const ARROW =
  'flex min-h-0 flex-1 items-center justify-center rounded-control border border-transparent text-textSecondary outline-none transition-colors hover:text-textPrimary focus-visible:border-primaryBlue active:scale-[0.97] disabled:opacity-35 disabled:hover:text-textSecondary';

export type Upload = (kind: FileKind, file: File, key?: string) => Promise<number | null>;
export type Size = { w: number; h: number; maxW: number; maxH: number };

function Spin({ id, word, value, max, onChange }: { id: string; word: string; value: number; max: number; onChange: (n: number) => void }) {
  const set = (n: number) => onChange(Math.min(max, Math.max(1, n)));
  const onKeyDown = (e: KeyboardEvent<HTMLSpanElement>) => {
    const next = { ArrowUp: value + 1, ArrowDown: value - 1, PageUp: max, PageDown: 1 }[e.key];
    if (next === undefined) return;
    e.preventDefault();
    if (next !== value) set(next);
  };
  return (
    <>
      <span
        id={id}
        role="spinbutton"
        tabIndex={0}
        aria-label={word}
        aria-valuenow={value}
        aria-valuemin={1}
        aria-valuemax={max}
        onKeyDown={onKeyDown}
        className="flex min-w-4 items-center justify-end text-sm tabular-nums text-textPrimary outline-none focus-visible:text-primaryBlue"
      >
        {value}
      </span>
      <div className="ml-0.5 flex w-4 flex-col max-md:w-6">
        <Tooltip content={`more ${word}`}>
          <button id={`${id}-more`} type="button" aria-label={`more ${word}`} disabled={value >= max} onClick={() => set(value + 1)} className={ARROW}>
            <RiArrowUpSFill size={13} aria-hidden />
          </button>
        </Tooltip>
        <Tooltip content={`less ${word}`}>
          <button id={`${id}-less`} type="button" aria-label={`less ${word}`} disabled={value <= 1} onClick={() => set(value - 1)} className={ARROW}>
            <RiArrowDownSFill size={13} aria-hidden />
          </button>
        </Tooltip>
      </div>
    </>
  );
}

function SizeBox({ id, b, size, onPatch }: { id: (part: string) => string; b: AboutBlock; size: Size; onPatch: (part: Partial<AboutBlock>) => void }) {
  return (
    <div
      id={id('size')}
      role="group"
      aria-label="size"
      className="flex h-7 shrink-0 items-stretch rounded-control border border-primaryStroke bg-backgroundSecondary pl-2 pr-0.5 max-md:h-10 bubble:pl-3 bubble:pr-2"
    >
      <Spin id={id('w')} word="width" value={b.w} max={size.maxW} onChange={(w) => onPatch({ w })} />
      <span aria-hidden className="flex items-center px-1 text-xs text-textTertiary">
        ×
      </span>
      <Spin id={id('h')} word="height" value={b.h} max={size.maxH} onChange={(h) => onPatch({ h })} />
    </div>
  );
}

function Swatch({ id, chip, value, none, open, onClick }: { id: string; chip: Chip; value: string; none: boolean; open: boolean; onClick: () => void }) {
  const word = COLOR_WORD[chip];
  return (
    <Tooltip content={`${word} · ${none ? 'none' : value || 'theme'}`}>
      <button
        id={id}
        type="button"
        aria-expanded={open}
        aria-label={`${word} color${none ? ', none' : value ? ` ${value}` : ', theme'}`}
        onClick={onClick}
        className={cn(
          'relative flex size-7 shrink-0 items-center justify-center overflow-hidden rounded-control border bg-background p-1 transition-colors active:scale-[0.97] max-md:size-10 max-md:p-1.5',
          open ? 'border-primaryBlue' : 'border-primaryStroke hover:border-secondaryStroke',
          none && 'after:absolute after:-top-1/4 after:left-1/2 after:h-[150%] after:w-[1.5px] after:rotate-45 after:bg-decrease'
        )}
      >
        {chip === 'paint' && (
          <span
            aria-hidden
            className={cn('size-full rounded-control border border-secondaryStroke', !value && 'bg-backgroundSecondary')}
            style={{ background: value || undefined }}
          />
        )}
        {chip === 'ink' && (
          <span
            aria-hidden
            className={cn('text-[15px] font-extrabold leading-none max-md:text-[19px]', !value && 'text-textPrimary')}
            style={{ color: value || undefined }}
          >
            A
          </span>
        )}
        {chip === 'edge' && (
          <span aria-hidden className={cn('size-full rounded-control border-[2.5px]', !value && 'border-secondaryStroke')} style={{ borderColor: value || undefined }} />
        )}
      </button>
    </Tooltip>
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
    <div className="relative flex min-w-0 flex-1 items-center">
      <input
        id={id}
        aria-label={label}
        aria-invalid={bad || undefined}
        aria-describedby={bad ? `${id}-error` : undefined}
        value={value}
        maxLength={500}
        placeholder="link"
        onChange={(e) => onChange(e.target.value)}
        className={cn(INPUT, 'h-7 min-w-0 flex-1 py-0 text-sm max-md:h-10', bad && 'border-decrease pr-7 focus:border-decrease')}
      />
      {bad && (
        <>
          <span id={`${id}-error`} className="sr-only">
            needs http or https
          </span>
          <Tooltip content="needs http or https">
            <span className="absolute right-2 flex text-decrease">
              <RiErrorWarningLine size={15} aria-hidden />
            </span>
          </Tooltip>
        </>
      )}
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

export function BlockSettings({
  block: b,
  name,
  onPatch,
  upload,
  uploads,
  size,
  onDuplicate,
  onPicture,
  onRemove
}: {
  block: AboutBlock;
  name: string;
  onPatch: (part: Partial<AboutBlock>) => void;
  upload: Upload;
  uploads: Readonly<Record<string, UploadState>>;
  size?: Size;
  onDuplicate: () => void;
  onPicture: () => void;
  onRemove: () => void;
}) {
  const [busy, setBusy] = useState('');
  const [failed, setFailed] = useState('');
  const [color, setColor] = useState<Chip | null>(null);
  const wants = WANTS[b.kind];

  const id = (part: string) => `about-set-${part}`;
  const toggle = (key: Chip) => setColor((now) => (now === key ? null : key));
  const paintTo = (hex: string) => onPatch(hex && b.fill !== 'card' ? { paint: hex, fill: 'card' } : { paint: hex });
  const shown: Chip[] = [];
  if (b.fill === 'card' || !(BARE.has(b.kind) || RETIRED_KINDS.has(b.kind))) shown.push('paint');
  shown.push('ink');
  if (b.fill !== 'none' || b.kind === 'divider') shown.push('edge');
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
      setBusy('');
      setFailed(err instanceof Error ? err.message : 'could not upload');
    }
  };
  const status = busy && (
    <p role="status" className="text-xs text-textTertiary">
      {busy}
    </p>
  );

  const style = (
    <>
      <div id={id('colors')} className="flex items-center gap-2">
        {shown.map((key) => (
          <Swatch
            key={key}
            id={id(`color-${key}-chip`)}
            chip={key}
            value={b[key] ?? ''}
            none={key === 'paint' && b.fill === 'none'}
            open={color === key}
            onClick={() => toggle(key)}
          />
        ))}
        <span className="flex-1" />
        <Segmented
          id={id('align')}
          label="align"
          value={b.align}
          options={ALIGNS.map((a) => ({ value: a, label: a, icon: ALIGN_ICON[a] }))}
          onChange={(align) => onPatch({ align })}
        />
      </div>
      {color && shown.includes(color) && (
        <ColorPick
          key={color}
          id={id(`color-${color}`)}
          label={COLOR_WORD[color]}
          value={b[color] ?? ''}
          fallback={FALLBACK[color]}
          onChange={(hex) => (color === 'paint' ? paintTo(hex) : onPatch({ [color]: hex }))}
        />
      )}
      <Select
        id={id('font')}
        label="font"
        value={b.font}
        options={FONTS.map((f) => ({ value: f, label: FONT_WORD[f], className: FONT_LOOK[f] }))}
        onChange={(font) => onPatch({ font })}
        className="w-full text-sm max-md:h-10 max-md:text-base"
      />
    </>
  );

  const link = wants.href && !RETIRED_KINDS.has(b.kind) && !isVideo(b);
  const settings = (
    <>
      {(link || size) && (
        <section aria-label={link && size ? 'link and size' : link ? 'link' : 'size'} className={SECTION}>
          <div id={id('size-row')} className="flex items-center gap-2">
            {link && <LinkInput id={id('href')} value={b.href} onChange={(href) => onPatch({ href })} />}
            {size && <SizeBox id={id} b={b} size={size} onPatch={onPatch} />}
          </div>
        </section>
      )}
      {!UNSTYLED.has(b.kind) && (
        <section aria-label="style" className={SECTION}>
          {style}
        </section>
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
    </>
  );

  return (
    <div id="about-block-settings" className="flex min-h-full flex-col gap-2.5">
      {settings}
      {MORE.has(b.kind) && (
        <section aria-label="content" className={SECTION}>
          <h3 className={HEAD}>content</h3>
          {more}
        </section>
      )}
      {status}
      <TextNotice id={id('upload-failed')} text={failed} onClose={() => setFailed('')} />
      {b.kind === 'image' && (
        <div className={SECTION}>
          <Button id="about-change-image" size="sm" className="w-full gap-1.5" onClick={onPicture}>
            <RiImageEditLine size={14} aria-hidden />
            {isVideo(b) ? 'change' : 'crop or change'}
          </Button>
        </div>
      )}
      <div id="about-block-actions" className={cn(SECTION, 'mt-auto flex-row flex-wrap')}>
        {!RETIRED_KINDS.has(b.kind) && (
          <Button id="about-duplicate" size="sm" className="flex-1 gap-1.5" onClick={onDuplicate}>
            <RiFileCopyLine size={14} aria-hidden />
            duplicate
          </Button>
        )}
        <Button id="about-modal-delete" size="sm" variant="outline-danger" className="flex-1 gap-1.5" onClick={onRemove}>
          <RiDeleteBinLine size={14} aria-hidden />
          delete
        </Button>
      </div>
    </div>
  );
}
