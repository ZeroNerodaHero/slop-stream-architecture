import { type AboutBlock, gridded, isBlank, readingOrder, usedRows } from '@/infra/about-blocks';

import { cellStyle, GridFrame, shownOn } from './AboutGrid';
import { BlockView, type PageMeta } from './BlockView';

export function PageView({
  blocks,
  cols,
  meta,
  name,
  phone,
  id
}: {
  blocks: readonly AboutBlock[];
  cols: number;
  meta: PageMeta;
  name: string;
  phone: boolean;
  id?: string;
}) {
  const kept = gridded(blocks, cols).filter((b) => shownOn(b, phone) && !isBlank(b, meta.socials.links.length));
  const shown = phone ? readingOrder(kept) : kept;
  return (
    <GridFrame phone={phone} rows={usedRows(shown)} cols={cols}>
      {shown.map((b) => (
        <div key={b.id} id={id ? `${id}-${b.id}` : undefined} data-kind={b.kind} style={cellStyle(b, phone, cols)} className="min-w-0">
          <BlockView b={b} name={name} meta={meta} phone={phone} />
        </div>
      ))}
    </GridFrame>
  );
}
