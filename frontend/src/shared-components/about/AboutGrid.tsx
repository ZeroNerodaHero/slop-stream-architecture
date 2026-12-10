import { type CSSProperties, type HTMLAttributes, type ReactNode, type Ref, useLayoutEffect, useState } from 'react';

import { type AboutBlock, gapFor } from '@/infra/about-blocks';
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

export function useLocalWidth(el: HTMLElement | null): number {
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    if (!el) return;
    const check = () => setWidth(el.clientWidth);
    check();
    const ro = new ResizeObserver(check);
    ro.observe(el);
    return () => ro.disconnect();
  }, [el]);
  return width;
}

export function fitOf(width: number, design = PHONE_AT): number {
  return width > 0 && width < design ? width / design : 1;
}

export function cellStyle(b: AboutBlock): CSSProperties {
  return { gridColumn: `${b.col} / span ${b.w}`, gridRow: `${b.row} / span ${b.h}` };
}

export function GridFrame({
  rows,
  cols,
  fixed = false,
  children,
  className,
  gridRef,
  ...rest
}: {
  rows: number;
  cols: number;
  fixed?: boolean;
  children: ReactNode;
  className?: string;
  gridRef?: Ref<HTMLDivElement>;
} & Omit<HTMLAttributes<HTMLDivElement>, 'children' | 'className'>) {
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
