import { RiExternalLinkLine, RiGroupLine, RiImageLine, RiMusic2Line, RiVideoLine } from '@remixicon/react';
import { useQuery } from '@tanstack/react-query';
import { type CSSProperties, type KeyboardEvent, type ReactNode, useRef, useState } from 'react';

import {
  ACCENTS,
  type AboutBlock,
  type AboutPage,
  DAY_MAX,
  SUB_MAX,
  TITLE_MAX,
  WEEKDAYS,
  compactCount,
  dayNotes,
  dayShows,
  dayStep,
  fileSrc,
  inkOn,
  isVideo,
  joinedWord,
  markdownToHtml,
  todayIndex,
  weekdaysOf,
  withDay
} from '@/infra/about-blocks';
import { api } from '@/infra/api';
import { hostOf } from '@/infra/socials';
import { buttonClassName } from '@/shared-components/Button';
import { ExternalLink } from '@/shared-components/ExternalLink';
import { Face } from '@/shared-components/Face';
import { SOCIAL_ICON } from '@/shared-components/Socials';
import { Tooltip } from '@/shared-components/Tooltip';
import { cn } from '@/utils/cn';

import { FROM, HtmlView } from './HtmlView';
import { InlineText } from './InlineText';
import { LinkRows } from './LinkRows';
import { RichText } from './RichText';

export type PageMeta = Omit<AboutPage, 'blocks' | 'changed'>;

export interface Inline {
  id: string;
  on: boolean;
  editable: boolean;
  bar: boolean;
  onPatch: (part: Partial<AboutBlock>) => void;
  day?: number;
  onDay?: (day: number) => void;
}

const LONG_TITLE = 28;

const NEUTRAL = 'linear-gradient(90deg, #0d1530, #1b2a55 55%, #2d2140)';
const DAY = 24 * 60 * 60 * 1000;

export function accentBg(accent: string): string {
  if (!accent) return NEUTRAL;
  return `linear-gradient(90deg, color-mix(in srgb, ${accent} 45%, #0b0b10), ${accent})`;
}

export function blendBg(b: Pick<AboutBlock, 'accent' | 'from' | 'to'>): string {
  if (!b.from && !b.to) return accentBg(b.accent);
  const [a, z] = b.accent ? [`color-mix(in srgb, ${b.accent} 45%, #0b0b10)`, b.accent] : ['#0d1530', '#2d2140'];
  return `linear-gradient(90deg, ${b.from || a}, ${b.to || z})`;
}

const INKED = '[&_*:not([data-link],[data-link]_*)]:text-inherit';
const TINTED = '[&_[data-link]]:text-[var(--ab-tint)]';

function look(b: AboutBlock, boxed: boolean, paint: boolean): { style: CSSProperties; className: string } {
  const style: Record<string, string> = {};
  if (paint && b.paint) style.backgroundColor = b.paint;
  if (boxed && b.edge) style.borderColor = b.edge;
  if (b.ink) style.color = b.ink;
  if (b.tint) style['--ab-tint'] = b.tint;
  return { style: style as CSSProperties, className: cn(b.ink && INKED, b.tint && TINTED) };
}

function tintedButton(b: AboutBlock, solid: boolean): CSSProperties | undefined {
  if (!b.tint) return undefined;
  return solid ? { backgroundColor: b.tint, borderColor: b.tint, color: inkOn(b.tint) } : { borderColor: b.tint, color: b.tint };
}

const FONT: Record<AboutBlock['font'], string> = { geist: 'font-sans', mono: 'font-mono', serif: 'font-serif', display: 'font-sans' };
const ALIGN: Record<AboutBlock['align'], string> = { left: 'text-left', center: 'text-center', right: 'text-right' };
const JUSTIFY: Record<AboutBlock['align'], string> = { left: 'justify-start', center: 'justify-center', right: 'justify-end' };
const CARD = 'rounded-card border border-primaryStroke bg-backgroundSecondary';
const TITLE = 'text-sm font-bold text-textPrimary';

function shortLink(href: string): string {
  try {
    const url = new URL(href);
    return `${url.host.replace(/^www\./, '')}${url.pathname === '/' ? '' : url.pathname}`;
  } catch {
    return href;
  }
}

function fmtClock(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const s = Math.floor(seconds);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function PlayGlyph({ size, playing = false }: { size: number; playing?: boolean }) {
  return (
    <svg aria-hidden viewBox="0 0 24 24" width={size} height={size} fill="currentColor">
      {playing ? (
        <>
          <rect x="6" y="5" width="4" height="14" />
          <rect x="14" y="5" width="4" height="14" />
        </>
      ) : (
        <polygon points="6,4 20,12 6,20" />
      )}
    </svg>
  );
}

function htmlOf(b: AboutBlock): string {
  return b.html ?? markdownToHtml(b.md);
}

function Missing({ icon, word }: { icon: ReactNode; word: string }) {
  return (
    <div className="flex h-full min-h-12 items-center justify-center gap-2 rounded-card border border-dashed border-secondaryStroke text-sm text-textTertiary">
      {icon}
      {word}
    </div>
  );
}

function Title({ b, children, className }: { b: AboutBlock; children: ReactNode; className?: string }) {
  return <h3 className={cn(TITLE, b.font === 'display' && 'font-extrabold uppercase tracking-wide', className)}>{children}</h3>;
}

function titled(b: AboutBlock, ink?: Inline): boolean {
  return Boolean(b.title) || Boolean(ink?.editable);
}

function TitleText({ b, ink, word = 'title' }: { b: AboutBlock; ink?: Inline; word?: string }) {
  if (!ink) return b.title;
  return (
    <InlineText
      id={`${ink.id}-title`}
      value={b.title}
      max={TITLE_MAX}
      label={word}
      placeholder={word}
      editable={ink.editable}
      onChange={(title) => ink.onPatch({ title })}
    />
  );
}

function TitleRow({ b, ink }: { b: AboutBlock; ink?: Inline }) {
  if (!titled(b, ink)) return null;
  return (
    <Title b={b}>
      <TitleText b={b} ink={ink} />
    </Title>
  );
}

function MoreLink({ href, align }: { href: string; align: AboutBlock['align'] }) {
  if (!href) return null;
  return (
    <p className={cn('text-sm', ALIGN[align])}>
      <ExternalLink data-link href={href} from={FROM} className="inline-flex items-center gap-1 text-primaryBlue underline-offset-2 hover:underline">
        {shortLink(href)}
        <RiExternalLinkLine size={12} aria-hidden />
      </ExternalLink>
    </p>
  );
}

function Shell({ b, name, children, pad = true }: { b: AboutBlock; name: string; children: ReactNode; pad?: boolean }) {
  const paint = look(b, b.fill !== 'none', b.fill === 'card');
  const style: CSSProperties =
    b.fill === 'accent'
      ? { backgroundImage: blendBg(b) }
      : b.fill === 'image' && b.bg > 0
        ? { backgroundImage: `linear-gradient(rgb(0 0 0 / 0.55), rgb(0 0 0 / 0.55)), url("${fileSrc(name, b.bg)}")` }
        : {};
  return (
    <div
      style={{ ...style, ...paint.style }}
      className={cn(
        'relative flex h-full min-w-0 flex-col gap-2',
        FONT[b.font],
        ALIGN[b.align],
        b.fill === 'card' && CARD,
        (b.fill === 'accent' || b.fill === 'image') && 'overflow-hidden rounded-card border border-transparent bg-cover bg-center text-white [&_*]:text-inherit',
        b.fill === 'image' && b.bg === 0 && 'border-primaryStroke bg-backgroundTertiary',
        pad && b.fill !== 'none' && 'p-3',
        paint.className
      )}
    >
      {children}
    </div>
  );
}

function Heading({ b, name, meta, phone, ink }: { b: AboutBlock; name: string; meta: PageMeta; phone: boolean; ink?: Inline }) {
  const banner = b.fill === 'accent' || b.fill === 'image';
  const art = banner && !phone && !b.accent && !b.from && !b.to && b.fill === 'accent' && !(ink && [...b.title].length > LONG_TITLE);
  const big = cn('text-2xl leading-tight text-textPrimary', b.font === 'display' || b.font === 'geist' ? 'font-extrabold tracking-tight' : 'font-bold');
  const body = (
    <div className={cn('flex min-h-20 items-center gap-4', JUSTIFY[b.align], banner && 'px-3 py-5', art && 'pr-24')}>
      <Face name={name} version={meta.avatar} className="size-14 shrink-0 rounded-avatar text-xl" />
      {ink ? (
        <div className={cn('min-w-0 flex-1', ALIGN[b.align])}>
          <h2 className={big}>
            <InlineText
              id={`${ink.id}-title`}
              value={b.title}
              max={TITLE_MAX}
              label="heading"
              placeholder="heading"
              editable={ink.editable}
              next={`${ink.id}-sub`}
              onChange={(title) => ink.onPatch({ title })}
            />
          </h2>
          <p className="text-sm text-textSecondary">
            <InlineText
              id={`${ink.id}-sub`}
              value={b.sub}
              max={SUB_MAX}
              label="tagline"
              placeholder="tagline"
              editable={ink.editable}
              onChange={(sub) => ink.onPatch({ sub })}
            />
          </p>
        </div>
      ) : (
        <div className={cn('min-w-0', ALIGN[b.align])}>
          <h2 className={cn('truncate', big)}>{b.title || name}</h2>
          {b.sub && <p className="truncate text-sm text-textSecondary">{b.sub}</p>}
        </div>
      )}
    </div>
  );
  return (
    <Shell b={b} name={name} pad={!banner}>
      {art && (
        <svg aria-hidden viewBox="0 0 40 40" className="absolute right-12 top-4 size-10">
          <circle cx="20" cy="20" r="20" fill="#f3e3a3" />
        </svg>
      )}
      {b.href && !ink ? (
        <ExternalLink href={b.href} from={FROM} className="block">
          {body}
        </ExternalLink>
      ) : (
        body
      )}
    </Shell>
  );
}

function Panel({ b, name, ink }: { b: AboutBlock; name: string; ink?: Inline }) {
  const title = ink ? (
    <InlineText
      id={`${ink.id}-title`}
      value={b.title}
      max={TITLE_MAX}
      label="title"
      placeholder="title"
      editable={ink.editable}
      onChange={(t) => ink.onPatch({ title: t })}
    />
  ) : (
    b.title
  );
  const header = b.fill === 'accent' || b.fill === 'image' || b.file > 0;
  const headStyle: CSSProperties =
    b.file > 0
      ? { backgroundImage: `linear-gradient(transparent 40%, rgb(0 0 0 / 0.6)), url("${fileSrc(name, b.file)}")` }
      : { backgroundImage: b.fill === 'image' && b.bg > 0 ? `url("${fileSrc(name, b.bg)}")` : blendBg(b) };
  const paint = look(b, b.fill !== 'none', b.fill !== 'none');
  return (
    <div style={paint.style} className={cn('flex h-full min-w-0 flex-col overflow-hidden', FONT[b.font], ALIGN[b.align], b.fill !== 'none' && CARD, paint.className)}>
      {header ? (
        <div style={headStyle} className={cn('flex min-h-14 items-end bg-cover bg-center px-3 py-2.5', b.file > 0 && 'min-h-28')}>
          <h3 className={cn('w-full text-lg font-extrabold uppercase leading-tight tracking-wide text-white', ALIGN[b.align])}>{title}</h3>
        </div>
      ) : (
        (b.title || ink) && (
          <Title b={b} className={cn(b.fill !== 'none' ? 'px-3 pt-3' : '')}>
            {title}
          </Title>
        )
      )}
      <div className={cn('flex flex-1 flex-col gap-2', b.fill !== 'none' ? 'p-3' : 'pt-2', !header && (b.title || ink) && b.fill !== 'none' && 'pt-1.5')}>
        {ink ? <Rich b={b} ink={ink} /> : <HtmlView html={htmlOf(b)} />}
        <MoreLink href={b.href} align={b.align} />
        {b.label && (
          <div className={cn('flex', JUSTIFY[b.align])}>
            {b.link ? (
              <ExternalLink data-link href={b.link} from={FROM} style={tintedButton(b, false)} className={buttonClassName('outline', 'gap-1.5 px-3 py-1 text-xs', 'sm')}>
                <RiExternalLinkLine size={12} aria-hidden />
                {b.label}
              </ExternalLink>
            ) : (
              <span data-link style={tintedButton(b, false)} className={buttonClassName('outline', 'gap-1.5 px-3 py-1 text-xs opacity-60', 'sm')}>
                {b.label}
              </span>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function Picture({ b, name, edit }: { b: AboutBlock; name: string; edit: boolean }) {
  if (b.file === 0) return edit ? <Missing icon={<RiImageLine size={16} aria-hidden />} word="picture or video" /> : null;
  if (isVideo(b))
    return (
      <Shell b={b} name={name}>
        <Player src={fileSrc(name, b.file)} className="h-full min-h-0" fit="object-cover" />
      </Shell>
    );
  const img = (
    <img
      src={fileSrc(name, b.file)}
      alt={b.title}
      draggable={false}
      className="block h-full min-h-0 w-full rounded-card border border-primaryStroke bg-black object-cover"
    />
  );
  return (
    <Shell b={b} name={name}>
      {b.href ? (
        <ExternalLink href={b.href} from={FROM} className="block h-full">
          {img}
        </ExternalLink>
      ) : (
        img
      )}
    </Shell>
  );
}

function Gallery({ b, name }: { b: AboutBlock; name: string }) {
  if (b.items.length === 0) return null;
  return (
    <Shell b={b} name={name}>
      <ul className="m-0 grid list-none grid-cols-[repeat(auto-fit,minmax(8.5rem,1fr))] gap-2 p-0">
        {b.items.map((item, i) => {
          const tile = (
            <div
              style={{
                backgroundImage:
                  item.file > 0
                    ? `linear-gradient(transparent 50%, rgb(0 0 0 / 0.65)), url("${fileSrc(name, item.file)}")`
                    : accentBg(ACCENTS[(i % (ACCENTS.length - 1)) + 1] ?? '')
              }}
              className="flex h-[84px] items-end overflow-hidden rounded-card bg-cover bg-center px-2 py-1.5"
            >
              {item.label && <span className="truncate text-xs font-semibold text-white">{item.label}</span>}
            </div>
          );
          return (
            <li key={`${item.file}-${i}`} className="min-w-0">
              {item.href ? (
                <ExternalLink href={item.href} from={FROM} aria-label={item.label || shortLink(item.href)} className="block">
                  {tile}
                </ExternalLink>
              ) : (
                tile
              )}
            </li>
          );
        })}
      </ul>
    </Shell>
  );
}

function Buttons({ b, name, phone, ink }: { b: AboutBlock; name: string; phone: boolean; ink?: Inline }) {
  if (ink?.on) {
    return (
      <Shell b={b} name={name}>
        <LinkRows id={`${ink.id}-links`} items={b.items} phone={phone} onItems={(items) => ink.onPatch({ items })} />
      </Shell>
    );
  }
  const items = b.items.filter((i) => i.label || i.href);
  if (items.length === 0) return ink ? <Missing icon={<RiExternalLinkLine size={16} aria-hidden />} word="links" /> : null;
  return (
    <Shell b={b} name={name}>
      <div className="flex flex-col gap-2">
        {items.map((item, i) => {
          const cls = buttonClassName(i === 0 ? 'primary' : 'secondary', 'w-full gap-1.5 py-2 text-xs', 'sm');
          const tinted = b.tint ? (i === 0 ? tintedButton(b, true) : { borderColor: b.tint }) : undefined;
          return item.href ? (
            <ExternalLink data-link key={`${item.label}-${i}`} href={item.href} from={FROM} style={tinted} className={cls}>
              <RiExternalLinkLine size={12} aria-hidden />
              <span className="truncate">{item.label || shortLink(item.href)}</span>
            </ExternalLink>
          ) : (
            <span data-link key={`${item.label}-${i}`} style={tinted} className={cls}>
              <span className="truncate">{item.label}</span>
            </span>
          );
        })}
      </div>
    </Shell>
  );
}

function Chips({ name, meta }: { name: string; meta: PageMeta }) {
  if (meta.socials.links.length === 0) return null;
  return (
    <ul className="m-0 flex list-none flex-wrap gap-1.5 p-0">
      {meta.socials.links.map((link, i) => {
        const Icon = SOCIAL_ICON[link.kind];
        const word = link.label || link.kind;
        const host = hostOf(link.url);
        return (
          <li key={`${link.url}-${i}`}>
            <Tooltip content={`${word} · ${host}`}>
              <ExternalLink
                href={link.url}
                from={`${name} put this link here, not this site.`}
                aria-label={`${word}, ${host}`}
                className="flex size-7 items-center justify-center rounded-control border border-primaryStroke bg-background text-textSecondary transition-colors hover:border-primaryBlue hover:text-textPrimary"
              >
                <Icon size={14} aria-hidden />
              </ExternalLink>
            </Tooltip>
          </li>
        );
      })}
    </ul>
  );
}

function SocialsBlock({ b, name, meta, edit, ink }: { b: AboutBlock; name: string; meta: PageMeta; edit: boolean; ink?: Inline }) {
  if (meta.socials.links.length === 0) return edit ? <Missing icon={<RiGroupLine size={16} aria-hidden />} word="socials" /> : null;
  return (
    <Shell b={b} name={name}>
      <TitleRow b={b} ink={ink} />
      <div className={cn('flex', JUSTIFY[b.align])}>
        <Chips name={name} meta={meta} />
      </div>
    </Shell>
  );
}

export function useWeekdays(name: string): boolean[] {
  const { data } = useQuery({
    queryKey: ['about-weekdays', name],
    queryFn: async () => {
      const to = new Date();
      const rows = await api.sessions(name, new Date(to.getTime() - 28 * DAY), to);
      return weekdaysOf(rows.map((r) => r.started_at));
    },
    staleTime: 10 * 60 * 1000
  });
  return data ?? WEEKDAYS.map(() => false);
}

const DAY_CHIP = 'relative min-w-0 cursor-pointer rounded-control border py-0.5 text-center text-[11px] font-semibold transition-colors';
const DAY_ON = 'border-primaryBlue/50 bg-primaryBlue/15 text-textPrimary';
const DAY_OFF = 'border-primaryStroke text-textTertiary';
const DAY_PICKED = 'border-primaryBlue bg-primaryBlue text-background';
const DAY_TODAY = 'outline outline-2 outline-offset-1 outline-primaryBlue';

export function DayTabs({
  id,
  label,
  on,
  day,
  today,
  onDay
}: {
  id: string;
  label: string;
  on: readonly boolean[];
  day: number;
  today: number;
  onDay: (day: number) => void;
}) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const next = dayStep(day, e.key);
    if (next === null) return;
    e.preventDefault();
    e.stopPropagation();
    onDay(next);
    refs.current[next]?.focus();
  };
  return (
    <div role="tablist" aria-label={label} onKeyDown={onKey} className="grid grid-cols-7 gap-1 p-[3px]">
      {WEEKDAYS.map((d, i) => {
        const picked = i === day;
        return (
          <button
            key={d}
            ref={(el) => {
              refs.current[i] = el;
            }}
            id={`${id}-tab-${d}`}
            type="button"
            role="tab"
            aria-selected={picked}
            aria-controls={`${id}-panel`}
            aria-current={i === today ? 'date' : undefined}
            aria-label={`${d}${i === today ? ', today' : ''}${on[i] ? ', streamed' : ''}`}
            tabIndex={picked ? 0 : -1}
            onClick={(e) => {
              e.stopPropagation();
              onDay(i);
            }}
            className={cn(DAY_CHIP, picked ? DAY_PICKED : cn('hover:border-primaryBlue', on[i] ? DAY_ON : DAY_OFF), i === today && DAY_TODAY)}
          >
            {d}
            {on[i] && <span aria-hidden className="absolute top-0.5 right-0.5 size-1 rounded-control bg-current" />}
          </button>
        );
      })}
    </div>
  );
}

function Schedule({ b, name, ink }: { b: AboutBlock; name: string; ink?: Inline }) {
  const on = useWeekdays(name);
  const notes = dayNotes(b);
  const today = todayIndex();
  const [own, setOwn] = useState(today);
  const day = ink?.day ?? own;
  const id = ink ? `${ink.id}-days` : `about-days-${b.id}`;
  const text = notes[day] ?? '';
  const shows = dayShows(notes, day, b.md);
  const shared = htmlOf(b);
  return (
    <Shell b={b} name={name}>
      <TitleRow b={b} ink={ink} />
      <DayTabs id={id} label="days streamed in the last 4 weeks" on={on} day={day} today={today} onDay={ink?.onDay ?? setOwn} />
      <div
        id={`${id}-panel`}
        role="tabpanel"
        aria-labelledby={`${id}-tab-${WEEKDAYS[day] ?? 'mo'}`}
        onClick={
          ink?.editable
            ? (e) => {
                if (e.target instanceof Element && e.target.closest('[role=textbox]')) return;
                const el = document.getElementById(`${id}-text`);
                if (!el) return;
                el.focus();
                window.getSelection()?.selectAllChildren(el);
                window.getSelection()?.collapseToEnd();
              }
            : undefined
        }
        className="relative min-h-0 flex-1 text-sm whitespace-pre-wrap text-textSecondary [overflow-wrap:anywhere]"
      >
        {ink?.editable ? (
          <>
            {shows === 'shared' && <HtmlView html={shared} className="pointer-events-none absolute inset-0 whitespace-normal opacity-50" />}
            <InlineText
              id={`${id}-text`}
              value={text}
              max={DAY_MAX}
              label={`${WEEKDAYS[day] ?? 'mo'} text`}
              placeholder={shows === 'shared' ? '' : 'description'}
              editable
              lines
              onChange={(v) => ink.onPatch({ days: withDay(b, day, v) })}
              className="min-h-full"
            />
          </>
        ) : shows === 'day' ? (
          text
        ) : shows === 'shared' ? (
          <HtmlView html={shared} className="whitespace-normal" />
        ) : null}
      </div>
    </Shell>
  );
}

function Player({ src, className, fit }: { src: string; className: string; fit?: string }) {
  const ref = useRef<HTMLVideoElement>(null);
  const [on, setOn] = useState(false);
  const [length, setLength] = useState(0);
  return (
    <div className={cn('relative w-full overflow-hidden rounded-card border border-primaryStroke bg-black', className)}>
      <video
        ref={ref}
        src={src}
        preload="metadata"
        playsInline
        controls={on}
        onLoadedMetadata={(e) => setLength(e.currentTarget.duration)}
        onEnded={() => setOn(false)}
        className={cn('h-full w-full', fit)}
      />
      {!on && (
        <button
          type="button"
          aria-label="play the clip"
          onClick={() => {
            setOn(true);
            ref.current?.play().catch(() => setOn(false));
          }}
          className="absolute inset-0 flex items-center justify-center text-white"
        >
          <PlayGlyph size={40} />
          {length > 0 && <span className="absolute bottom-2 right-2 rounded-control bg-black/70 px-1.5 text-xs tabular-nums">{fmtClock(length)}</span>}
        </button>
      )}
    </div>
  );
}

function Clip({ b, name, edit, ink }: { b: AboutBlock; name: string; edit: boolean; ink?: Inline }) {
  if (b.file === 0) return edit ? <Missing icon={<RiVideoLine size={16} aria-hidden />} word="clip" /> : null;
  return (
    <Shell b={b} name={name}>
      <TitleRow b={b} ink={ink} />
      <Player src={fileSrc(name, b.file)} className="aspect-video" />
    </Shell>
  );
}

function Sound({ b, name, edit, ink }: { b: AboutBlock; name: string; edit: boolean; ink?: Inline }) {
  const audio = useRef<HTMLAudioElement | null>(null);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [length, setLength] = useState(0);
  const [broken, setBroken] = useState(false);
  if (b.file === 0) return edit ? <Missing icon={<RiMusic2Line size={16} aria-hidden />} word="sound" /> : null;
  const seekTo = (fraction: number) => {
    const el = audio.current;
    if (!el || !length) return;
    el.currentTime = Math.min(length, Math.max(0, fraction * length));
  };
  return (
    <Shell b={b} name={name}>
      <TitleRow b={b} ink={ink} />
      <audio
        ref={audio}
        src={fileSrc(name, b.file)}
        preload="metadata"
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => setPlaying(false)}
        onTimeUpdate={(e) => setTime(e.currentTarget.currentTime)}
        onLoadedMetadata={(e) => setLength(e.currentTarget.duration)}
        onError={() => setBroken(true)}
      />
      <div className="flex items-center gap-2">
        <Tooltip content={broken ? 'cannot play this sound' : playing ? 'pause' : 'play'}>
          <button
            type="button"
            aria-label={playing ? 'pause' : 'play'}
            disabled={broken}
            onClick={() => {
              const el = audio.current;
              if (!el) return;
              if (el.paused) el.play().catch(() => setPlaying(false));
              else el.pause();
            }}
            className="flex size-6 shrink-0 items-center justify-center rounded-control border border-primaryStroke bg-background text-primaryBlue hover:border-primaryBlue disabled:opacity-40"
          >
            <PlayGlyph size={10} playing={playing} />
          </button>
        </Tooltip>
        <div
          role="slider"
          aria-label="position in the sound"
          aria-valuemin={0}
          aria-valuemax={Math.floor(length)}
          aria-valuenow={Math.floor(time)}
          tabIndex={0}
          onKeyDown={(e) => {
            const by = e.key === 'ArrowRight' ? 5 : e.key === 'ArrowLeft' ? -5 : 0;
            if (!by || !length) return;
            e.preventDefault();
            seekTo((time + by) / length);
          }}
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            seekTo((e.clientX - r.left) / r.width);
          }}
          className="h-5 flex-1 cursor-pointer overflow-hidden rounded-control bg-backgroundTertiary focus:outline-none focus-visible:outline focus-visible:outline-1 focus-visible:outline-primaryBlue"
        >
          <div className="h-full bg-primaryBlue/40" style={{ width: `${length ? (time / length) * 100 : 0}%` }} />
        </div>
        <span className="shrink-0 text-xs tabular-nums text-textTertiary">{fmtClock(length ? length - time : 0)}</span>
      </div>
    </Shell>
  );
}

const STAT_COLS = ['grid-cols-1', 'grid-cols-1', 'grid-cols-2', 'grid-cols-3'];
const STAT_ROOM = 'min-h-0 flex-1 [container-type:size]';
const STAT_ROOM_TALL = 'flex flex-1 flex-col justify-center [container-type:inline-size]';
const STAT_GRID = cn(
  '[@container(max-height:63.98px)_and_(max-width:14.99rem)]:grid-flow-col [@container(max-height:63.98px)_and_(max-width:14.99rem)]:grid-cols-none [@container(max-height:63.98px)_and_(max-width:14.99rem)]:auto-cols-auto [@container(max-height:63.98px)_and_(max-width:14.99rem)]:justify-between',
  '[@container(min-height:64px)_and_(max-height:159.98px)_and_(max-width:14.99rem)]:grid-cols-1 [@container(min-height:64px)_and_(max-height:159.98px)_and_(max-width:14.99rem)]:gap-y-0.5',
  '[@container(min-height:160px)_and_(max-width:14.99rem)]:grid-cols-1 [@container(min-height:160px)_and_(max-width:14.99rem)]:gap-y-2'
);
const STAT_GRID_TALL = '[@container(max-width:14.99rem)]:grid-cols-1 [@container(max-width:14.99rem)]:gap-y-1';
const STAT_ITEM = cn(
  'flex min-w-0 items-baseline gap-1.5',
  '[@container(min-height:42px)_and_(min-width:15rem)]:flex-col [@container(min-height:42px)_and_(min-width:15rem)]:items-stretch [@container(min-height:42px)_and_(min-width:15rem)]:gap-0.5',
  '[@container(min-height:160px)_and_(max-width:14.99rem)]:flex-col [@container(min-height:160px)_and_(max-width:14.99rem)]:items-stretch [@container(min-height:160px)_and_(max-width:14.99rem)]:gap-0.5'
);
const STAT_ITEM_TALL = cn(
  'flex min-w-0 flex-col items-stretch gap-0.5',
  '[@container(max-width:14.99rem)]:flex-row [@container(max-width:14.99rem)]:items-baseline [@container(max-width:14.99rem)]:gap-1.5'
);
const STAT_VALUE = cn(
  'truncate text-base font-extrabold leading-6 tabular-nums text-textPrimary',
  '[@container(min-height:64px)_and_(max-height:159.98px)_and_(max-width:14.99rem)]:leading-5',
  '[@container(min-height:42px)_and_(max-height:51.98px)_and_(min-width:15rem)]:text-lg [@container(min-height:42px)_and_(max-height:51.98px)_and_(min-width:15rem)]:leading-6',
  '[@container(min-height:52px)_and_(min-width:15rem)]:text-2xl [@container(min-height:52px)_and_(min-width:15rem)]:leading-8',
  '[@container(min-height:160px)_and_(max-width:14.99rem)]:text-2xl [@container(min-height:160px)_and_(max-width:14.99rem)]:leading-8'
);
const STAT_VALUE_TALL = cn(
  'truncate text-2xl font-extrabold leading-8 tabular-nums text-textPrimary',
  '[@container(max-width:14.99rem)]:text-xl [@container(max-width:14.99rem)]:leading-7'
);
const STAT_WORD = cn(
  'truncate text-[10px] font-semibold uppercase leading-4 tracking-wider text-textTertiary',
  '[@container(max-height:63.98px)_and_(max-width:14.99rem)]:sr-only'
);

function Stats({ b, name, meta, phone }: { b: AboutBlock; name: string; meta: PageMeta; phone: boolean }) {
  const figures: [string, string][] = [
    [compactCount(meta.followers), 'followers'],
    [compactCount(meta.streams), 'streams']
  ];
  const joined = joinedWord(meta.joined);
  if (joined) figures.push([joined, 'joined']);
  return (
    <Shell b={b} name={name}>
      <div className={phone ? STAT_ROOM_TALL : STAT_ROOM}>
        <dl className={cn('grid h-full content-center items-center gap-x-3', STAT_COLS[figures.length], phone ? STAT_GRID_TALL : STAT_GRID)}>
          {figures.map(([value, word]) => (
            <div key={word} className={cn('flex min-w-0', JUSTIFY[b.align])}>
              <div className={phone ? STAT_ITEM_TALL : STAT_ITEM}>
                <dt className={cn('order-2', STAT_WORD)}>{word}</dt>
                <dd className={cn('order-1', phone ? STAT_VALUE_TALL : STAT_VALUE)}>{value}</dd>
              </div>
            </div>
          ))}
        </dl>
      </div>
      {b.socials && meta.socials.links.length > 0 && (
        <div className={cn('flex', JUSTIFY[b.align])}>
          <Chips name={name} meta={meta} />
        </div>
      )}
    </Shell>
  );
}

function Quote({ b, name, ink }: { b: AboutBlock; name: string; ink?: Inline }) {
  const html = htmlOf(b);
  if (!html && !ink) return null;
  return (
    <Shell b={b} name={name}>
      <figure className="flex flex-col gap-1.5">
        <blockquote className="border-l-2 border-primaryBlue pl-3">
          {ink ? <Rich b={b} ink={ink} className="text-base italic text-textPrimary" /> : <HtmlView html={html} className="text-base italic text-textPrimary" />}
        </blockquote>
        {ink ? (
          <figcaption className="flex gap-1 pl-3 text-xs text-textTertiary">
            <span aria-hidden>—</span>
            <InlineText
              id={`${ink.id}-sub`}
              value={b.sub}
              max={SUB_MAX}
              label="who"
              placeholder="who"
              editable={ink.editable}
              onChange={(sub) => ink.onPatch({ sub })}
            />
          </figcaption>
        ) : (
          b.sub && <figcaption className="pl-3 text-xs text-textTertiary">— {b.sub}</figcaption>
        )}
      </figure>
    </Shell>
  );
}

function Divider({ b, ink }: { b: AboutBlock; ink?: Inline }) {
  const line = b.edge ? { backgroundColor: b.edge } : undefined;
  return (
    <div role="separator" className="flex items-center gap-3 py-1">
      <span style={line} className="h-px flex-1 bg-primaryStroke" />
      {titled(b, ink) && (
        <span style={b.ink ? { color: b.ink } : undefined} className="text-[11px] font-semibold uppercase tracking-wider text-textTertiary">
          <TitleText b={b} ink={ink} word="word" />
        </span>
      )}
      <span style={line} className="h-px flex-1 bg-primaryStroke" />
    </div>
  );
}

function Rich({ b, ink, className }: { b: AboutBlock; ink: Inline; className?: string }) {
  return (
    <RichText
      id={`${ink.id}-md`}
      md={b.md}
      label="text"
      placeholder={b.kind === 'text' ? 'write something' : 'text'}
      editable={ink.editable}
      bar={ink.bar}
      onChange={(md) => ink.onPatch({ md })}
      className={className}
      boldOnly={b.kind === 'text'}
    />
  );
}

const LINKED =
  'block h-full rounded-card transition-opacity focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primaryBlue [&>div]:transition-colors';
const LINKED_CARD = 'hover:[&>div]:border-primaryBlue focus-visible:[&>div]:border-primaryBlue';

function TextBlock({ b, name, edit, ink }: { b: AboutBlock; name: string; edit: boolean; ink?: Inline }) {
  const html = htmlOf(b);
  if (!html && !edit) return null;
  const linked = Boolean(b.href) && !ink && !edit;
  const shell = (
    <Shell b={b} name={name}>
      {ink ? (
        <Rich b={b} ink={ink} />
      ) : html ? (
        <HtmlView html={html} plain={linked} className="[&_h3]:text-sm" />
      ) : (
        <p className="text-sm text-textTertiary">write something</p>
      )}
    </Shell>
  );
  if (!linked) return shell;
  return (
    <ExternalLink
      id={`about-text-link-${b.id}`}
      data-text-link=""
      href={b.href}
      from={FROM}
      className={cn(LINKED, b.fill === 'card' && !b.edge ? LINKED_CARD : 'hover:opacity-80')}
    >
      {shell}
    </ExternalLink>
  );
}

export function BlockView({
  b,
  name,
  meta,
  edit = false,
  phone = false,
  ink
}: {
  b: AboutBlock;
  name: string;
  meta: PageMeta;
  edit?: boolean;
  phone?: boolean;
  ink?: Inline;
}) {
  switch (b.kind) {
    case 'heading':
      return <Heading b={b} name={name} meta={meta} phone={phone} ink={ink} />;
    case 'text':
      return <TextBlock b={b} name={name} edit={edit} ink={ink} />;
    case 'panel':
      return <Panel b={b} name={name} ink={ink} />;
    case 'image':
      return <Picture b={b} name={name} edit={edit} />;
    case 'gallery':
      return b.items.length === 0 && edit ? <Missing icon={<RiImageLine size={16} aria-hidden />} word="gallery" /> : <Gallery b={b} name={name} />;
    case 'buttons':
      return <Buttons b={b} name={name} phone={phone} ink={ink} />;
    case 'socials':
      return <SocialsBlock b={b} name={name} meta={meta} edit={edit} ink={ink} />;
    case 'schedule':
      return <Schedule b={b} name={name} ink={ink} />;
    case 'clip':
      return <Clip b={b} name={name} edit={edit} ink={ink} />;
    case 'sound':
      return <Sound b={b} name={name} edit={edit} ink={ink} />;
    case 'stats':
      return <Stats b={b} name={name} meta={meta} phone={phone} />;
    case 'quote':
      return <Quote b={b} name={name} ink={ink} />;
    case 'divider':
      return edit ? (
        <div className="flex min-h-6 flex-col justify-center">
          <Divider b={b} ink={ink} />
        </div>
      ) : (
        <Divider b={b} />
      );
  }
}
