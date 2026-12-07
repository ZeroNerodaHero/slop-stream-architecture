import { useLayoutEffect, useRef } from 'react';

import { capText } from '@/infra/about-blocks';
import { cn } from '@/utils/cn';

import { EMPTY_HINT } from './RichText';

export function InlineText({
  id,
  value,
  max,
  label,
  placeholder,
  editable,
  next,
  onChange,
  className
}: {
  id: string;
  value: string;
  max: number;
  label: string;
  placeholder: string;
  editable: boolean;
  next?: string;
  onChange: (v: string) => void;
  className?: string;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && el.textContent !== value) el.textContent = value;
  }, [value]);
  const count = [...value].length;
  const near = editable && count >= max * 0.8;
  return (
    <span className={cn('relative block min-w-0', near && 'pb-3.5')}>
      <span
        ref={ref}
        id={id}
        role={editable ? 'textbox' : undefined}
        aria-label={label}
        contentEditable={editable ? 'plaintext-only' : undefined}
        suppressContentEditableWarning
        data-placeholder={placeholder}
        data-empty={editable && !value ? '' : undefined}
        onInput={(e) => {
          const el = e.currentTarget;
          const raw = el.textContent ?? '';
          const v = capText(raw, max);
          if (v !== raw) {
            el.textContent = v;
            window.getSelection()?.selectAllChildren(el);
            window.getSelection()?.collapseToEnd();
          }
          onChange(v);
        }}
        onPaste={(e) => {
          e.preventDefault();
          const room = max - count + [...(window.getSelection()?.toString() ?? '')].length;
          if (room <= 0) return;
          document.execCommand('insertText', false, capText(e.clipboardData.getData('text/plain'), room));
        }}
        onKeyDown={(e) => {
          if (e.key !== 'Enter') return;
          e.preventDefault();
          const to = next ? document.getElementById(next) : null;
          if (to) {
            to.focus();
            const s = window.getSelection();
            s?.selectAllChildren(to);
            s?.collapseToEnd();
          } else e.currentTarget.closest<HTMLElement>('[data-block]')?.focus();
        }}
        className={cn(
          'block min-w-0 outline-none [overflow-wrap:anywhere]',
          EMPTY_HINT,
          editable && 'pointer-events-auto cursor-text select-text whitespace-pre-wrap focus:-mx-1 focus:rounded-control focus:bg-white/10 focus:px-1',
          className
        )}
      />
      {near && (
        <span aria-hidden className="pointer-events-none absolute right-0 bottom-0 text-[11px] leading-none font-normal text-textTertiary tabular-nums">
          {count}/{max}
        </span>
      )}
    </span>
  );
}
