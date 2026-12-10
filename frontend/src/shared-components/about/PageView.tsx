import { memo, useMemo } from 'react';

import { type AboutBlock, gridded, isBlank, PHONE_COLS, readingOrder, usedRows } from '@/infra/about-blocks';

import { cellStyle, GridFrame, shownOn } from './AboutGrid';
import { BlockView, type PageMeta } from './BlockView';

const PageCell = memo(function PageCell({
  b,
  cols,
  pcols,
  meta,
  name,
  phone,
  id
}: {
  b: AboutBlock;
  cols: number;
  pcols: number;
  meta: PageMeta;
  name: string;
  phone: boolean;
  id?: string;
}) {
  return (
    <div id={id ? `${id}-${b.id}` : undefined} data-kind={b.kind} style={cellStyle(b, phone, cols, pcols)} className="min-w-0">
      <BlockView b={b} name={name} meta={meta} phone={phone} />
    </div>
  );
});

export function PageView({
  blocks,
  cols,
  pcols = PHONE_COLS,
  meta,
  name,
  phone,
  id
}: {
  blocks: readonly AboutBlock[];
  cols: number;
  pcols?: number;
  meta: PageMeta;
  name: string;
  phone: boolean;
  id?: string;
}) {
  const socials = meta.socials.links.length;
  const shown = useMemo(() => {
    const kept = gridded(blocks, cols).filter((b) => shownOn(b, phone) && !isBlank(b, socials));
    return phone ? readingOrder(kept) : kept;
  }, [blocks, cols, phone, socials]);
  return (
    <GridFrame phone={phone} rows={usedRows(shown)} cols={cols} pcols={pcols}>
      {shown.map((b) => (
        <PageCell key={b.id} b={b} cols={cols} pcols={pcols} meta={meta} name={name} phone={phone} id={id} />
      ))}
    </GridFrame>
  );
}
