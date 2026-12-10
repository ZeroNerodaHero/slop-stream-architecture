import { memo, useMemo, useState } from 'react';

import { type AboutBlock, gridded, isBlank, usedRows } from '@/infra/about-blocks';

import { cellStyle, fitOf, GridFrame, PHONE_AT, useLocalWidth } from './AboutGrid';
import { BlockView, type PageMeta } from './BlockView';

const PageCell = memo(function PageCell({ b, meta, name, id }: { b: AboutBlock; meta: PageMeta; name: string; id?: string }) {
  return (
    <div id={id ? `${id}-${b.id}` : undefined} data-kind={b.kind} style={cellStyle(b)} className="min-w-0">
      <BlockView b={b} name={name} meta={meta} />
    </div>
  );
});

export function PageView({ blocks, cols, meta, name, id }: { blocks: readonly AboutBlock[]; cols: number; meta: PageMeta; name: string; id?: string }) {
  const socials = meta.socials.links.length;
  const shown = useMemo(() => gridded(blocks, cols).filter((b) => !isBlank(b, socials)), [blocks, cols, socials]);
  const [frame, setFrame] = useState<HTMLDivElement | null>(null);
  const fit = fitOf(useLocalWidth(frame));
  return (
    <div ref={setFrame} data-fit={fit < 1 ? fit.toFixed(3) : undefined}>
      <div style={fit < 1 ? { width: PHONE_AT, zoom: fit } : undefined}>
        <GridFrame rows={usedRows(shown)} cols={cols}>
          {shown.map((b) => (
            <PageCell key={b.id} b={b} meta={meta} name={name} id={id} />
          ))}
        </GridFrame>
      </div>
    </div>
  );
}
