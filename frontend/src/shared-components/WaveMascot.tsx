import { useAtomValue } from 'jotai';
import type { CSSProperties } from 'react';

import { paletteAtom } from '@/infra/atoms/settings-atoms';
import { isDark } from '@/infra/theme';
import { BOW, OUTLINE, WHITE } from '@/shared-components/avatar-data';
import { BURY_PATHS, HAND_PATHS } from '@/shared-components/bury-paths';
import { colorOf } from '@/shared-components/GeneratedAvatar';
import { cn } from '@/utils/cn';

const FACE = '#ffdbba';
const CLOTHES = `color-mix(in srgb, var(--u) 70%, ${OUTLINE})`;

export function useMascotColor(name: string): string {
  const palette = useAtomValue(paletteAtom);
  return colorOf(name, isDark(palette.background) ? 0.7 : 0.55);
}

export function WaveMascot({ name, size = 96, className }: { name: string; size?: number; className?: string }) {
  const color = useMascotColor(name);
  return (
    <svg
      viewBox="0 0 128 128"
      shapeRendering="crispEdges"
      aria-hidden
      data-mascot="wave"
      className={cn('wave-mascot block shrink-0 overflow-visible', className)}
      style={{ '--u': color, width: size, height: size } as CSSProperties}
    >
      <g className="bob">
        <path style={{ fill: OUTLINE }} d={BURY_PATHS.outline} />
        <path style={{ fill: FACE }} d={BURY_PATHS.skin} />
        <path style={{ fill: 'var(--u)' }} d={BURY_PATHS.hair} />
        <path style={{ fill: WHITE }} d={BURY_PATHS.white} />
        <path style={{ fill: BOW }} d={BURY_PATHS.bow} />
        <path style={{ fill: CLOTHES }} d={BURY_PATHS.clothes} />
        <g className="paw">
          <g transform="translate(102 46) scale(2)">
            <path style={{ fill: OUTLINE }} d={HAND_PATHS.outline} />
            <path style={{ fill: FACE }} d={HAND_PATHS.skin} />
          </g>
        </g>
      </g>
    </svg>
  );
}
