import { RiCheckLine, RiFileCopyLine } from '@remixicon/react';
import { useEffect, useState } from 'react';

import { Tooltip } from '@/shared-components/Tooltip';

const TINT = 'bg-[color-mix(in_srgb,currentColor_10%,transparent)]';
const COPIED_MS = 1500;
const COPY_BUTTON =
  'flex h-6 w-6 items-center justify-center rounded-control border border-primaryStroke bg-backgroundSecondary text-textTertiary transition-colors duration-100 hover:border-primaryBlue hover:text-textPrimary focus-visible:border-primaryBlue focus-visible:outline-none max-md:h-9 max-md:w-9';
const COPY_SPOT =
  'absolute right-1 top-1 opacity-0 transition-opacity duration-150 focus-within:opacity-100 group-hover/code:opacity-100 [@media(hover:none)]:opacity-100';

export function InlineCode({ code }: { code: string }) {
  return <code className={`rounded-bubble-join px-[4px] py-px font-code text-[0.9em] [overflow-wrap:anywhere] ${TINT}`}>{code}</code>;
}

export function CodeBlock({ code, lang }: { code: string; lang?: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), COPIED_MS);
    return () => clearTimeout(t);
  }, [copied]);
  return (
    <span data-code-block="" data-lang={lang} className={`group/code relative my-1 block max-w-full whitespace-normal rounded-card border border-primaryStroke ${TINT}`}>
      {lang && <span className="block px-2 pt-1 font-code text-[10px] leading-tight text-textTertiary">{lang}</span>}
      <code className="block overflow-x-auto overflow-y-hidden whitespace-pre px-2 py-1.5 font-code text-[12.5px] leading-[1.45]">{code}</code>
      <span className={COPY_SPOT}>
        <Tooltip content={copied ? 'copied' : 'copy'}>
          <button
            type="button"
            data-code-copy=""
            aria-label={copied ? 'copied' : 'copy code'}
            className={COPY_BUTTON}
            onClick={() => {
              void navigator.clipboard
                ?.writeText(code)
                .then(() => setCopied(true))
                .catch(() => undefined);
            }}
          >
            {copied ? <RiCheckLine aria-hidden size={14} /> : <RiFileCopyLine aria-hidden size={14} />}
          </button>
        </Tooltip>
      </span>
    </span>
  );
}
