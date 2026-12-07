import type { RemixiconComponentType } from '@remixicon/react';

import { cn } from '@/utils/cn';

interface LabeledSwitchProps {
  id: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
  on: { text: string; Icon: RemixiconComponentType };
  off: { text: string; Icon: RemixiconComponentType };
  className?: string;
  disabled?: boolean;
}

export function LabeledSwitch({ id, checked, onChange, label, on, off, className, disabled }: LabeledSwitchProps) {
  const Icon = checked ? on.Icon : off.Icon;
  return (
    <button
      id={id}
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn(
        'relative h-[34px] w-[104px] shrink-0 rounded-control border text-[13px] font-semibold leading-none transition-[background-color,border-color,transform] duration-150 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primaryBlue active:scale-[0.97] disabled:opacity-40 disabled:active:scale-100 motion-reduce:transition-none motion-reduce:active:scale-100 max-md:h-10 max-md:w-28',
        checked ? 'border-textPrimary bg-textPrimary' : 'border-secondaryStroke bg-background',
        className
      )}
    >
      <span
        aria-hidden
        className={cn(
          'absolute left-[3px] top-[3px] flex h-[26px] w-[26px] items-center justify-center rounded-control transition-transform duration-150 ease-move motion-reduce:transition-none max-md:h-8 max-md:w-8',
          checked ? 'translate-x-[70px] bg-background text-textPrimary max-md:translate-x-[72px]' : 'bg-increase text-white'
        )}
      >
        <Icon size={16} />
      </span>
      <span aria-hidden className={cn('absolute top-1/2 -translate-y-1/2', checked ? 'left-3 text-background' : 'right-3 text-textPrimary')}>
        {checked ? on.text : off.text}
      </span>
    </button>
  );
}
