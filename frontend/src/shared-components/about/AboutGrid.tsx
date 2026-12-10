import { type CSSProperties, type HTMLAttributes, type ReactNode, type Ref, useLayoutEffect, useState } from 'react';

import { type AboutBlock, gapFor, PHONE_COLS, phoneColumns, unitPx } from '@/infra/about-blocks';
import { cn } from '@/utils/cn';

export { gapFor };

export const PHONE_AT = 560;

const PHONE_GRID: Record<number, string> = { 1: 'grid-cols-1', 2: 'grid-cols-2', 3: 'grid-cols-3' };

export function cellSize(cols: number): string {
  return `calc((100cqw - ${(cols - 1) * gapFor(cols)}px) / ${cols})`;
}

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

export function cellStyle(b: AboutBlock, phone: boolean, cols: number, pcols: number = PHONE_COLS): CSSProperties {
  if (!phone) return { gridColumn: `${b.col} / span ${b.w}`, gridRow: `${b.row} / span ${b.h}` };
  const n = Math.max(1, phoneColumns(b.phone, pcols));
  const unit = unitPx(cols);
  const gap = gapFor(cols);
  return { gridColumn: `span ${n} / span ${n}`, ...(b.kind === 'image' ? { aspectRatio: `${unit * b.w - gap} / ${unit * b.h - gap}` } : {}) };
}

export function shownOn(b: AboutBlock, phone: boolean): boolean {
  return !phone || b.phone !== 'hide';
}

export function GridFrame({
  phone,
  rows,
  cols,
  pcols = PHONE_COLS,
  fixed = false,
  children,
  className,
  gridRef,
  ...rest
}: {
  phone: boolean;
  rows: number;
  cols: number;
  pcols?: number;
  fixed?: boolean;
  children: ReactNode;
  className?: string;
  gridRef?: Ref<HTMLDivElement>;
} & Omit<HTMLAttributes<HTMLDivElement>, 'children' | 'className'>) {
  if (phone)
    return (
      <div ref={gridRef} {...rest} data-pcols={pcols} className={cn('grid gap-2', PHONE_GRID[pcols] ?? PHONE_GRID[PHONE_COLS], className)}>
        {children}
      </div>
    );
  const cell = cellSize(cols);
  return (
    <div className="[container-type:inline-size]">
      <div
        ref={gridRef}
        {...rest}
        style={{
          gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`,
          gridTemplateRows: `repeat(${Math.max(1, rows)}, ${fixed ? cell : `minmax(${cell}, auto)`})`,
          gap: gapFor(cols)
        }}
        className={cn('grid', className)}
      >
        {children}
      </div>
    </div>
  );
}
