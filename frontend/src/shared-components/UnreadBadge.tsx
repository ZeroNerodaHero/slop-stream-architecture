import { unreadLabel, unreadText } from '@/infra/unread';
import { cn } from '@/utils/cn';

interface UnreadBadgeProps {
  count: number;
  id?: string;
  className?: string;
}

export function UnreadBadge({ count, id, className }: UnreadBadgeProps) {
  if (count <= 0) return null;
  return (
    <span
      id={id}
      role="img"
      aria-label={unreadLabel(count)}
      data-unread={count}
      className={cn(
        'pointer-events-none absolute -right-1.5 -top-1.5 flex h-4 min-w-4 items-center justify-center rounded-control border border-background bg-primaryBlue px-0.5 text-[10px] font-semibold leading-none tabular-nums text-background bubble:right-[calc(14.645%-0.5rem)] bubble:top-[calc(14.645%-0.5rem)] max-md:h-[1.125rem] max-md:min-w-[1.125rem] max-md:text-xs',
        className
      )}
    >
      {unreadText(count)}
    </span>
  );
}
