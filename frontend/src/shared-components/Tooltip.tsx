import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { placeCard } from '@/shared-components/group-card';
import { cn } from '@/utils/cn';

export type TooltipAt = 'top' | 'bottom' | 'left' | 'right';

const GAP = 8;
const EDGE = 4;
const OPPOSITE: Record<TooltipAt, TooltipAt> = { top: 'bottom', bottom: 'top', left: 'right', right: 'left' };
export const TIP_CARD = 'overflow-hidden rounded-card border border-primaryStroke bg-backgroundSecondary px-2 py-1 text-xs font-semibold text-textPrimary';
const TIP = `pointer-events-none fixed left-0 top-0 z-[70] whitespace-nowrap motion-safe:transition-opacity motion-safe:duration-150 motion-safe:[@starting-style]:opacity-0 ${TIP_CARD}`;
const TIP_DELAY_MS = 400;
const TIP_SKIP_MS = 300;
const CARD_LINGER_MS = 250;
const warm = { until: 0 };

interface TooltipProps {
  content: ReactNode;
  at?: TooltipAt;
  id?: string;
  className?: string;
  hideOnPress?: boolean;
  open?: boolean;
  beside?: boolean;
  children: ReactNode;
}

interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

function around(wrapper: HTMLElement): Box | null {
  let box: Box | null = null;
  for (const el of wrapper.children) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) continue;
    box = box
      ? { left: Math.min(box.left, r.left), top: Math.min(box.top, r.top), right: Math.max(box.right, r.right), bottom: Math.max(box.bottom, r.bottom) }
      : { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
  }
  return box;
}

function hostOf(wrapper: HTMLElement): HTMLElement {
  return wrapper.closest<HTMLElement>('dialog:modal') ?? document.body;
}

export function Tooltip({ content, at = 'top', id, className, hideOnPress = false, open = false, beside = false, children }: TooltipProps) {
  const wrapper = useRef<HTMLSpanElement | null>(null);
  const tip = useRef<HTMLSpanElement | null>(null);
  const [hover, setHover] = useState(false);
  const [focus, setFocus] = useState(false);
  const [host, setHost] = useState<HTMLElement | null>(null);
  const press = useRef<'idle' | 'down' | 'after'>('idle');
  const [pressed, setPressed] = useState<'idle' | 'down' | 'after'>('idle');
  const shown = !!content && (open || ((hover || focus) && pressed === 'idle'));
  const wait = useRef<ReturnType<typeof setTimeout> | null>(null);

  const hold = () => {
    if (wait.current) clearTimeout(wait.current);
    wait.current = null;
  };

  const later = (show: () => void) => {
    hold();
    if (performance.now() < warm.until) {
      show();
      return;
    }
    wait.current = setTimeout(() => {
      wait.current = null;
      show();
    }, TIP_DELAY_MS);
  };

  const linger = () => {
    hold();
    warm.until = performance.now() + TIP_SKIP_MS;
    wait.current = setTimeout(() => {
      wait.current = null;
      setHover(false);
    }, CARD_LINGER_MS);
  };

  useEffect(
    () => () => {
      if (wait.current) clearTimeout(wait.current);
    },
    []
  );

  useLayoutEffect(() => {
    if (open && wrapper.current) setHost(hostOf(wrapper.current));
  }, [open]);

  useEffect(() => {
    if (!shown) return;
    return () => {
      warm.until = performance.now() + TIP_SKIP_MS;
    };
  }, [shown]);

  useEffect(() => {
    press.current = pressed;
    if (pressed === 'idle') return;
    const release = () => {
      press.current = 'after';
      setPressed('after');
    };
    const away = (e: PointerEvent) => {
      if (e.target instanceof Node && wrapper.current?.contains(e.target)) return;
      press.current = 'idle';
      setPressed('idle');
    };
    if (pressed === 'down') {
      window.addEventListener('pointerup', release, true);
      window.addEventListener('pointercancel', release, true);
    } else {
      window.addEventListener('pointermove', away, true);
    }
    return () => {
      window.removeEventListener('pointerup', release, true);
      window.removeEventListener('pointercancel', release, true);
      window.removeEventListener('pointermove', away, true);
    };
  }, [pressed]);

  useLayoutEffect(() => {
    const el = tip.current;
    if (!shown || !el) return;
    const place = () => {
      const box = wrapper.current && around(wrapper.current);
      if (!box) return;
      const h = el.offsetHeight;
      const vw = document.documentElement.clientWidth;
      const vh = document.documentElement.clientHeight;
      if (beside) {
        const chat = wrapper.current?.closest<HTMLElement>('[data-chat-panel]') ?? null;
        const line = chat && wrapper.current?.closest<HTMLElement>('p');
        const spot = placeCard({ badge: box, row: line && chat.contains(line) ? line.getBoundingClientRect() : box, panel: chat?.getBoundingClientRect() ?? null, h, vw, vh });
        const width = spot.width === null ? '' : `${spot.width}px`;
        if (el.style.width !== width) el.style.width = width;
        el.style.left = `${spot.left}px`;
        el.style.top = `${spot.top}px`;
        return;
      }
      const w = el.offsetWidth;
      const midX = (box.left + box.right - w) / 2;
      const midY = (box.top + box.bottom - h) / 2;
      const spot = (side: TooltipAt): [number, number] =>
        side === 'top'
          ? [midX, box.top - GAP - h]
          : side === 'bottom'
            ? [midX, box.bottom + GAP]
            : side === 'left'
              ? [box.left - GAP - w, midY]
              : [box.right + GAP, midY];
      const room = (side: TooltipAt) => {
        const [x, y] = spot(side);
        return side === 'top' || side === 'bottom' ? y >= EDGE && y + h <= vh - EDGE : x >= EDGE && x + w <= vw - EDGE;
      };
      const [x, y] = spot(room(at) || !room(OPPOSITE[at]) ? at : OPPOSITE[at]);
      el.style.left = `${Math.max(EDGE, Math.min(x, vw - w - EDGE))}px`;
      el.style.top = `${Math.max(EDGE, Math.min(y, vh - h - EDGE))}px`;
    };
    place();
    const grew = new ResizeObserver(place);
    grew.observe(el);
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    return () => {
      grew.disconnect();
      window.removeEventListener('scroll', place, true);
      window.removeEventListener('resize', place);
    };
  }, [shown, at, host, beside]);

  return (
    <>
      <span
        ref={wrapper}
        className="contents"
        onPointerEnter={(e) => {
          if (e.pointerType === 'touch' || press.current !== 'idle') return;
          setHost(hostOf(e.currentTarget));
          later(() => setHover(true));
        }}
        onPointerDown={
          hideOnPress
            ? () => {
                press.current = 'down';
                setPressed('down');
                hold();
                setHover(false);
                setFocus(false);
              }
            : undefined
        }
        onPointerLeave={() => {
          hold();
          if (beside && shown) {
            linger();
            return;
          }
          if (shown) warm.until = performance.now() + TIP_SKIP_MS;
          setHover(false);
        }}
        onFocus={(e) => {
          setHost(hostOf(e.currentTarget));
          if (e.target instanceof Element && e.target.matches(':focus-visible')) later(() => setFocus(true));
          else setFocus(false);
        }}
        onBlur={() => {
          hold();
          setFocus(false);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            hold();
            setHover(false);
            setFocus(false);
          }
        }}
      >
        {children}
      </span>
      {shown &&
        host &&
        createPortal(
          <span
            ref={tip}
            id={id}
            role="tooltip"
            onPointerEnter={beside ? hold : undefined}
            onPointerLeave={beside ? linger : undefined}
            className={cn(TIP, beside && 'pointer-events-auto', className)}
          >
            {content}
          </span>,
          host
        )}
    </>
  );
}
