import { type ComponentProps, type KeyboardEvent, type RefObject, useEffect, useLayoutEffect } from 'react';

import { cn } from '@/utils/cn';

export const MAX_COMPOSER_LINES = 6;

export function isSendKey(e: KeyboardEvent<HTMLTextAreaElement | HTMLInputElement>): boolean {
  return e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229;
}

function px(value: string): number {
  const n = parseFloat(value);
  return Number.isFinite(n) ? n : 0;
}

export function fitComposer(el: HTMLTextAreaElement) {
  const top = el.scrollTop;
  el.style.height = '';
  el.style.paddingTop = '';
  el.style.paddingBottom = '';
  el.style.overflowY = '';
  const cs = getComputedStyle(el);
  const min = px(cs.minHeight);
  const padTop = px(cs.paddingTop);
  const padBottom = px(cs.paddingBottom);
  const border = px(cs.borderTopWidth) + px(cs.borderBottomWidth);
  const line = px(cs.lineHeight) || px(cs.fontSize) * 1.2;
  el.style.minHeight = '0';
  el.style.height = '0px';
  const natural = el.scrollHeight + border;
  el.style.minHeight = '';
  const max = line * MAX_COMPOSER_LINES + padTop + padBottom + border;
  el.toggleAttribute('data-multi', natural > line + padTop + padBottom + border + 1);
  if (natural < min) {
    const extra = (min - natural) / 2;
    el.style.paddingTop = `${padTop + extra}px`;
    el.style.paddingBottom = `${padBottom + extra}px`;
    el.style.height = `${min}px`;
    el.style.overflowY = 'hidden';
  } else {
    el.style.height = `${Math.min(natural, max)}px`;
    el.style.overflowY = natural > max + 0.5 ? 'auto' : 'hidden';
  }
  el.scrollTop = el.selectionEnd === el.value.length ? el.scrollHeight : top;
}

export function ChatTextBox({
  ref,
  value,
  className,
  ...rest
}: Omit<ComponentProps<'textarea'>, 'ref'> & { ref: RefObject<HTMLTextAreaElement | null>; value: string }) {
  useLayoutEffect(() => {
    if (ref.current) fitComposer(ref.current);
  }, [ref, value]);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    let width = el.clientWidth;
    const watch = new ResizeObserver(() => {
      if (el.clientWidth === width) return;
      width = el.clientWidth;
      fitComposer(el);
    });
    watch.observe(el);
    return () => watch.disconnect();
  }, [ref]);
  return <textarea ref={ref} rows={1} value={value} className={cn('block resize-none overflow-hidden', className, 'data-[multi]:rounded-card')} {...rest} />;
}
