import { type ButtonHTMLAttributes, type ReactNode, useId, useLayoutEffect, useRef, useState } from 'react';

import { cn } from './cn';

type Variant = 'primary' | 'secondary' | 'outline';
type Size = 'md' | 'sm';

const VARIANTS: Record<Variant, string> = {
  primary: 'bg-primaryBlue border-primaryBlue text-background hover:bg-primaryBlueHover hover:border-primaryBlueHover disabled:hover:bg-primaryBlue disabled:hover:border-primaryBlue',
  secondary: 'bg-backgroundSecondary border-primaryStroke text-textPrimary hover:border-secondaryStroke hover:bg-backgroundTertiary disabled:hover:border-primaryStroke disabled:hover:bg-backgroundSecondary',
  outline: 'bg-transparent border-primaryBlue text-primaryBlue hover:bg-primaryBlue/10 disabled:hover:bg-transparent'
};

const SIZES: Record<Size, string> = {
  md: 'h-11 px-5 text-sm',
  sm: 'h-8 px-3 text-sm max-md:h-11'
};

export const CONTROL = 'h-11 md:h-8';

export function buttonClass(variant: Variant = 'secondary', size: Size = 'sm', className?: string): string {
  return cn(
    'inline-flex shrink-0 items-center justify-center gap-1.5 rounded-control border font-semibold transition-[color,background-color,border-color,transform] duration-100 active:scale-[0.97] motion-reduce:active:scale-100',
    'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primaryBlue',
    'disabled:cursor-not-allowed disabled:opacity-50',
    SIZES[size],
    VARIANTS[variant],
    className
  );
}

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant;
  size?: Size;
}

export function Button({ variant = 'secondary', size = 'sm', className, type = 'button', ...props }: ButtonProps) {
  return <button type={type} className={buttonClass(variant, size, className)} {...props} />;
}

const GAP = 6;
const EDGE = 4;

export function Tooltip({ content, children }: { content: string | null; children: ReactNode }) {
  const id = useId();
  const wrap = useRef<HTMLSpanElement>(null);
  const tip = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = useState(false);

  useLayoutEffect(() => {
    const el = tip.current;
    const anchor = wrap.current?.firstElementChild;
    if (!el || !anchor) return;
    if (!open || !content) {
      if (el.matches(':popover-open')) el.hidePopover();
      return;
    }
    el.showPopover();
    const a = anchor.getBoundingClientRect();
    const t = el.getBoundingClientRect();
    const left = Math.min(Math.max(EDGE, a.left + a.width / 2 - t.width / 2), window.innerWidth - t.width - EDGE);
    const above = a.top - t.height - GAP;
    const top = above >= EDGE ? above : a.bottom + GAP;
    el.style.left = `${left}px`;
    el.style.top = `${top}px`;
  }, [open, content]);

  const show = () => setOpen(true);
  const hide = () => setOpen(false);

  return (
    <span
      ref={wrap}
      className="contents"
      onPointerEnter={show}
      onPointerLeave={hide}
      onFocus={show}
      onBlur={hide}
      onPointerDown={hide}
      onKeyDown={(e) => {
        if (e.key === 'Escape') hide();
      }}
    >
      {children}
      <span
        ref={tip}
        id={id}
        popover="manual"
        role="tooltip"
        className="tip pointer-events-none fixed whitespace-nowrap rounded-card border border-primaryStroke bg-backgroundSecondary px-2 py-1 text-xs font-semibold text-textPrimary"
      >
        {content}
      </span>
    </span>
  );
}

export function Chip({ children, tone = 'plain' }: { children: ReactNode; tone?: 'plain' | 'blue' | 'red' | 'green' }) {
  const tones = {
    plain: 'border-primaryStroke text-textSecondary',
    blue: 'border-primaryBlue/50 text-primaryBlue',
    red: 'border-decrease/50 text-decrease',
    green: 'border-increase/50 text-increase'
  };
  return <span className={cn('inline-flex h-6 items-center rounded-control border px-2 text-xs font-semibold', tones[tone])}>{children}</span>;
}

export function Avatar({ name, src, size = 24, className }: { name: string; src: string | null; size?: number; className?: string }) {
  const [broken, setBroken] = useState(false);
  const letter = (name.match(/[a-z0-9]/i)?.[0] ?? '?').toUpperCase();
  const box = cn('inline-flex shrink-0 items-center justify-center overflow-hidden rounded-avatar border border-primaryStroke bg-backgroundTertiary', className);
  const style = { width: size, height: size };
  if (!src || broken) {
    return (
      <span aria-hidden className={cn(box, 'font-semibold text-textSecondary')} style={{ ...style, fontSize: Math.max(10, Math.round(size * 0.45)) }}>
        {letter}
      </span>
    );
  }
  return (
    <span aria-hidden className={box} style={style}>
      <img src={src} alt="" width={size} height={size} loading="lazy" decoding="async" onError={() => setBroken(true)} className="h-full w-full object-cover" />
    </span>
  );
}
