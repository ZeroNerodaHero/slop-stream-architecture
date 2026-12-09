import { type CSSProperties, type HTMLAttributes, type ReactNode, type Ref, useLayoutEffect, useState } from 'react';

import { type AboutBlock, COLS, phoneColumns } from '@/infra/about-blocks';
import { cn } from '@/utils/cn';

export const PHONE_AT = 560;
export const GAP = 8;
export const CELL = `calc((100cqw - ${(COLS - 1) * GAP}px) / ${COLS})`;

export function useWidth(el: HTMLElement | null): number {
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    if (!el) return;
    const check = () => setWidth(el.getBoundingClientRect().width);
    check();
    const ro = new ResizeObserver(check);
    ro.observe(el);
    return () => ro.disconnect();
  }, [el]);
  return width;
}

export function useNarrow(el: HTMLElement | null, at = PHONE_AT): boolean {
  const width = useWidth(el);
  return width > 0 && width < at;
}

export function cellStyle(b: AboutBlock, phone: boolean): CSSProperties {
  if (!phone) return { gridColumn: `${b.col} / span ${b.w}`, gridRow: `${b.row} / span ${b.h}` };
  const n = Math.max(1, phoneColumns(b.phone));
  return { gridColumn: `span ${n} / span ${n}`, ...(b.kind === 'image' ? { aspectRatio: `${66 * b.w - GAP} / ${66 * b.h - GAP}` } : {}) };
}

export function shownOn(b: AboutBlock, phone: boolean): boolean {
  return !phone || b.phone !== 'hide';
}

export function GridFrame({
  phone,
  rows,
  fixed = false,
  children,
  className,
  gridRef,
  ...rest
}: {
  phone: boolean;
  rows: number;
  fixed?: boolean;
  children: ReactNode;
  className?: string;
  gridRef?: Ref<HTMLDivElement>;
} & Omit<HTMLAttributes<HTMLDivElement>, 'children' | 'className'>) {
  if (phone)
    return (
      <div ref={gridRef} {...rest} className={cn('grid grid-cols-2 gap-2', className)}>
        {children}
      </div>
    );
  return (
    <div className="[container-type:inline-size]">
      <div
        ref={gridRef}
        {...rest}
        style={{ gridTemplateRows: `repeat(${Math.max(1, rows)}, ${fixed ? CELL : `minmax(${CELL}, auto)`})` }}
        className={cn('grid grid-cols-10 gap-2', className)}
      >
        {children}
      </div>
    </div>
  );
}
