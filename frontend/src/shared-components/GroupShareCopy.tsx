import { RiCheckLine, RiLink } from '@remixicon/react';
import { type ReactNode, useEffect, useRef, useState } from 'react';

import { copyText } from '@/infra/copy-text';
import { COPIED_MS } from '@/infra/group-share';
import { Tooltip } from '@/shared-components/Tooltip';
import { cn } from '@/utils/cn';

export function GroupShareCopy({ id, url, className, children }: { id: string; url: string; className?: string; children: ReactNode }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    []
  );

  const copy = () => {
    void copyText(url).then((ok) => {
      if (!ok) return;
      if (timer.current) clearTimeout(timer.current);
      setCopied(true);
      timer.current = setTimeout(() => {
        timer.current = null;
        setCopied(false);
      }, COPIED_MS);
    });
  };

  return (
    <Tooltip content="copy link" hideOnPress>
      <button
        id={id}
        type="button"
        aria-label="copy link"
        data-copied={copied || undefined}
        onClick={copy}
        className={cn(
          'group/share relative block shrink-0 overflow-hidden rounded-card text-left outline-none transition-transform duration-100 active:scale-[0.97] motion-reduce:active:scale-100',
          className
        )}
      >
        {children}
        <span
          aria-hidden
          className={cn(
            'pointer-events-none absolute inset-0 flex items-center justify-center rounded-card bg-black/50 opacity-0 transition-opacity duration-150 group-focus-visible/share:opacity-100 [@media(hover:hover)]:group-hover/share:opacity-100',
            copied && 'opacity-100'
          )}
        >
          <span className="flex h-8 w-8 items-center justify-center rounded-control border border-primaryStroke bg-backgroundSecondary text-textPrimary">
            {copied ? <RiCheckLine id={`${id}-check`} size={18} className="text-increase" /> : <RiLink size={18} />}
          </span>
        </span>
      </button>
    </Tooltip>
  );
}
