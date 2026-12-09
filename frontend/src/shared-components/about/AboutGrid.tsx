import { type CSSProperties, type HTMLAttributes, type ReactNode, type Ref, useLayoutEffect, useState } from 'react';

import { type AboutBlock, gapFor, phoneColumns, unitPx } from '@/infra/about-blocks';
import { cn } from '@/utils/cn';

export { gapFor };

export const PHONE_AT = 560;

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

export function cellStyle(b: AboutBlock, phone: boolean, cols: number): CSSProperties {
  if (!phone) return { gridColumn: `${b.col} / span ${b.w}`, gridRow: `${b.row} / span ${b.h}` };
  const n = Math.max(1, phoneColumns(b.phone));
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
  fixed = false,
  children,
  className,
  gridRef,
  ...rest
}: {
  phone: boolean;
  rows: number;
  cols: number;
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
