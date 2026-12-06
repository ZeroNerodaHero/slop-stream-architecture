export const SECTION_TITLE =
  "flex items-baseline gap-2 border-b-4 pb-1 text-xl font-semibold leading-tight bubble:items-center bubble:rounded-control bubble:border-b-0 bubble:bg-backgroundTertiary bubble:px-4 bubble:py-1.5 bubble:before:h-2 bubble:before:w-2 bubble:before:shrink-0 bubble:before:rounded-control bubble:before:content-['']";
export const LIVE_LINE = 'border-increase bubble:before:bg-increase';
export const OFFLINE_LINE = 'border-textTertiary bubble:before:bg-textTertiary';
export const SECTION_COUNT = 'text-textSecondary';

export type Section = 'live' | 'offline';

export const SECTION_LINE: Record<Section, string> = { live: LIVE_LINE, offline: OFFLINE_LINE };

export const SECTION_DOT: Record<Section, string> = { live: 'bg-increase', offline: 'bg-textTertiary' };
