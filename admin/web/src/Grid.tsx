import type { CSSProperties, ReactNode } from 'react';

import { cn } from './cn';

export function ModuleGrid({ id, children }: { id?: string; children: ReactNode }) {
  return (
    <div id={id} className="grid auto-rows-[5.5rem] grid-cols-2 gap-3 md:grid-cols-10">
      {children}
    </div>
  );
}

export function Module({
  id,
  colSpan,
  rowSpan,
  phoneSpan = 2,
  className,
  children
}: {
  id?: string;
  colSpan: number;
  rowSpan: number;
  phoneSpan?: 1 | 2;
  className?: string;
  children: ReactNode;
}) {
  const style = { '--c': colSpan, '--r': rowSpan, '--pc': phoneSpan } as CSSProperties;
  return (
    <section
      id={id}
      style={style}
      className={cn(
        'flex min-h-0 min-w-0 flex-col rounded-panel border border-primaryStroke bg-backgroundSecondary [grid-column:span_var(--pc)/span_var(--pc)] [grid-row:span_var(--r)/span_var(--r)] md:[grid-column:span_var(--c)/span_var(--c)]',
        className
      )}
    >
      {children}
    </section>
  );
}
