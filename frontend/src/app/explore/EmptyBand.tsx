import type { ReactNode } from 'react';

import { GeneratedAvatar } from '@/shared-components/GeneratedAvatar';

const FAN = [
  { name: 'drift', left: 0, top: 16, turn: -8, opacity: 0.55 },
  { name: 'rally', left: 56, top: 2, turn: 3, opacity: 0.9 },
  { name: 'boost', left: 112, top: 20, turn: 10, opacity: 0.55 }
];

export function EmptyBand({ id, line, children }: { id: string; line: ReactNode; children?: ReactNode }) {
  return (
    <div
      id={id}
      className="flex min-h-[168px] w-full items-center gap-7 overflow-hidden rounded-card border border-dashed border-primaryStroke px-7 py-5 max-md:flex-col max-md:items-start max-md:gap-4 max-md:p-[18px]"
    >
      <div aria-hidden className="relative h-[120px] w-[210px] shrink-0">
        {FAN.map((tile) => (
          <span
            key={tile.name}
            className="absolute h-24 w-24 overflow-hidden rounded-card border border-primaryStroke bg-backgroundSecondary"
            style={{ left: tile.left, top: tile.top, transform: `rotate(${tile.turn}deg)`, opacity: tile.opacity }}
          >
            <GeneratedAvatar name={tile.name} className="h-full w-full rounded-none border-0" />
            <span className="absolute inset-x-0 bottom-0 h-[30px] bg-gradient-to-t from-black/60 to-transparent" />
          </span>
        ))}
      </div>
      <div className="min-w-0">
        <p className="text-[26px] font-bold leading-tight tracking-[-0.01em] text-textPrimary max-md:text-[22px]">{line}</p>
        {children && <div className="mt-3 flex flex-wrap gap-2">{children}</div>}
      </div>
    </div>
  );
}
