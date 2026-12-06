import { RiCloseLine, RiSearchLine } from '@remixicon/react';
import type { InputHTMLAttributes, ReactNode, Ref } from 'react';

import { FIELD_BOX } from '@/shared-components/input';
import { Tooltip } from '@/shared-components/Tooltip';
import { cn } from '@/utils/cn';

export const SEARCH_BOX =
  'relative flex min-h-8 min-w-0 cursor-text flex-wrap items-center gap-1 rounded-control border border-primaryStroke bg-background py-0.5 text-sm text-textPrimary focus-within:border-primaryBlue max-md:min-h-10 max-md:text-[length:max(1rem,16px)]';

export const SEARCH_ICON = 'pointer-events-none absolute top-1/2 -translate-y-1/2 text-textTertiary';

export const SEARCH_CLEAR =
  'flex h-6 w-6 shrink-0 items-center justify-center rounded-control border border-transparent text-textTertiary transition-[color,background-color,border-color,transform] duration-100 hover:border-primaryStroke hover:bg-backgroundTertiary hover:text-textPrimary focus-visible:border-primaryBlue focus-visible:text-primaryBlue focus-visible:outline-none active:scale-[0.97] motion-reduce:active:scale-100 max-md:h-8 max-md:w-8';

interface SearchInputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'id' | 'value' | 'type' | 'placeholder' | 'className'> {
  id: string;
  label: string;
  value: string;
  ref?: Ref<HTMLInputElement>;
  chips?: ReactNode;
  bare?: boolean;
  folded?: boolean;
  mirrored?: boolean;
  onClear?: () => void;
  className?: string;
  inputClassName?: string;
}

export function SearchInput({ id, label, value, ref, chips, bare, folded, mirrored, onClear, className, inputClassName, ...input }: SearchInputProps) {
  const focus = () => document.getElementById(id)?.focus();
  return (
    <div
      onMouseDown={(e) => {
        if (e.target !== e.currentTarget) return;
        e.preventDefault();
        focus();
      }}
      className={cn(
        SEARCH_BOX,
        FIELD_BOX,
        folded ? 'px-0' : mirrored ? 'flex-row-reverse pl-1 pr-9 max-md:pr-10' : 'pl-9 pr-1 max-md:pl-10',
        className
      )}
    >
      <RiSearchLine aria-hidden size={16} className={cn(SEARCH_ICON, mirrored ? 'right-[9px] max-md:right-[13px]' : 'left-[9px] max-md:left-[13px]')} />
      {chips}
      <label htmlFor={id} className="sr-only">
        {label}
      </label>
      <input
        ref={ref}
        id={id}
        type="search"
        value={value}
        placeholder={bare ? undefined : 'search'}
        className={cn(
          'h-6 min-w-[4rem] flex-1 bg-transparent px-0 leading-snug text-textPrimary outline-none placeholder:text-textTertiary [&::-webkit-search-cancel-button]:appearance-none [&::-webkit-search-decoration]:appearance-none',
          mirrored && 'pl-2',
          folded && 'min-w-0 text-transparent placeholder:text-transparent',
          inputClassName
        )}
        {...input}
      />
      {onClear && !folded && (value !== '' || bare) && (
        <Tooltip content="clear">
          <button
            type="button"
            aria-label="clear"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              onClear();
              focus();
            }}
            className={SEARCH_CLEAR}
          >
            <RiCloseLine aria-hidden size={16} />
          </button>
        </Tooltip>
      )}
    </div>
  );
}
