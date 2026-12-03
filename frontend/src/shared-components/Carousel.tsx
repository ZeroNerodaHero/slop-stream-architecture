import { RiArrowLeftSLine, RiArrowRightSLine } from '@remixicon/react';
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';

import { buttonClassName } from '@/shared-components/Button';
import { Tooltip } from '@/shared-components/Tooltip';
import { cn } from '@/utils/cn';

const still = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

export const CAROUSEL_TRACK =
  'flex snap-x snap-mandatory gap-3 overflow-x-auto overscroll-x-contain pb-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden [&>li]:shrink-0 [&>li]:snap-start';

export const CAROUSEL_STEP = 0.85;

interface CarouselProps {
  id: string;
  label: string;
  title?: ReactNode;
  className?: string;
  trackClassName?: string;
  children: ReactNode;
}

export function Carousel({ id, label, title, className, trackClassName, children }: CarouselProps) {
  const track = useRef<HTMLUListElement | null>(null);
  const [ends, setEnds] = useState({ back: false, next: false });

  const measure = useCallback(() => {
    const el = track.current;
    if (!el) return;
    const back = el.scrollLeft > 1;
    const next = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
    setEnds((was) => (was.back === back && was.next === next ? was : { back, next }));
  }, []);

  useEffect(() => {
    const el = track.current;
    if (!el) return;
    measure();
    const sized = new ResizeObserver(measure);
    sized.observe(el);
    const changed = new MutationObserver(measure);
    changed.observe(el, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
    return () => {
      sized.disconnect();
      changed.disconnect();
    };
  }, [measure]);

  const go = (dir: 1 | -1) => {
    const el = track.current;
    if (!el) return;
    el.scrollBy({ left: dir * el.clientWidth * CAROUSEL_STEP, behavior: still() ? 'auto' : 'smooth' });
  };

  const back = (
    <Tooltip content="back">
      <button
        type="button"
        id={`${id}-back`}
        aria-label="back"
        aria-controls={`${id}-track`}
        disabled={!ends.back}
        onClick={() => go(-1)}
        className={buttonClassName('secondary', 'h-8 w-8 p-0')}
      >
        <RiArrowLeftSLine aria-hidden size={18} />
      </button>
    </Tooltip>
  );
  const next = (
    <Tooltip content="more">
      <button
        type="button"
        id={`${id}-next`}
        aria-label="more"
        aria-controls={`${id}-track`}
        disabled={!ends.next}
        onClick={() => go(1)}
        className={buttonClassName('secondary', 'h-8 w-8 p-0')}
      >
        <RiArrowRightSLine aria-hidden size={18} />
      </button>
    </Tooltip>
  );
  const list = (
    <ul ref={track} id={`${id}-track`} aria-label={label} onScroll={measure} className={cn(CAROUSEL_TRACK, trackClassName)}>
      {children}
    </ul>
  );

  if (title === undefined) {
    return (
      <div id={id} className={cn('relative', className)}>
        {list}
        {ends.back && <span className="absolute left-2 top-1/2 z-10 -translate-y-1/2 max-md:hidden">{back}</span>}
        {ends.next && <span className="absolute right-2 top-1/2 z-10 -translate-y-1/2 max-md:hidden">{next}</span>}
      </div>
    );
  }

  return (
    <div id={id} className={cn('relative', className)}>
      <div className="mb-2.5 flex min-h-8 items-center gap-2">
        <h3 className="flex min-w-0 items-baseline gap-2 font-semibold text-textSecondary">{title}</h3>
        <div className={cn('ml-auto flex shrink-0 gap-1.5 max-md:hidden', !ends.back && !ends.next && 'hidden')}>
          {back}
          {next}
        </div>
      </div>
      {list}
    </div>
  );
}
