import type { RemixiconComponentType } from '@remixicon/react';

export function BadgedIcon({ base: Base, badge: Badge, size = 18 }: { base: RemixiconComponentType; badge: RemixiconComponentType; size?: number }) {
  return (
    <span aria-hidden className="relative inline-block shrink-0 leading-none" style={{ width: size, height: size }}>
      <Base size={size} />
      <span className="absolute -bottom-[3px] -right-[3px] rounded-full bg-backgroundSecondary p-px leading-none group-hover:bg-backgroundTertiary group-disabled:bg-backgroundSecondary">
        <Badge size={Math.round(size * 0.6)} />
      </span>
    </span>
  );
}
