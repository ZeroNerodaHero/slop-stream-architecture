import { RiGlobalLine, RiLockLine } from '@remixicon/react';

import { cn } from '@/utils/cn';

interface VisibilityToggleProps {
  isPublic: boolean;
  onChange: (isPublic: boolean) => void;
  ids: [string, string];
  className?: string;
  disabled?: boolean;
}

export function VisibilityToggle({ isPublic, onChange, ids, className, disabled }: VisibilityToggleProps) {
  const Icon = isPublic ? RiGlobalLine : RiLockLine;
  return (
    <button
      id={ids[1]}
      type="button"
      role="switch"
      aria-checked={!isPublic}
      aria-label="private"
      disabled={disabled}
      onClick={() => onChange(!isPublic)}
      className={cn(
        'relative h-[34px] w-[104px] shrink-0 rounded-control border text-[13px] font-semibold leading-none transition-[background-color,border-color,transform] duration-150 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primaryBlue active:scale-[0.97] disabled:opacity-40 disabled:active:scale-100 motion-reduce:transition-none motion-reduce:active:scale-100 max-md:h-10 max-md:w-28',
        isPublic ? 'border-secondaryStroke bg-background' : 'border-textPrimary bg-textPrimary',
        className
      )}
    >
      <span
        aria-hidden
        className={cn(
          'absolute left-[3px] top-[3px] flex h-[26px] w-[26px] items-center justify-center rounded-control transition-transform duration-150 ease-move motion-reduce:transition-none max-md:h-8 max-md:w-8',
          isPublic ? 'bg-increase text-white' : 'translate-x-[70px] bg-background text-textPrimary max-md:translate-x-[72px]'
        )}
      >
        <Icon size={16} />
      </span>
      <span aria-hidden className={cn('absolute top-1/2 -translate-y-1/2', isPublic ? 'right-3 text-textPrimary' : 'left-3 text-background')}>
        {isPublic ? 'public' : 'private'}
      </span>
    </button>
  );
}
