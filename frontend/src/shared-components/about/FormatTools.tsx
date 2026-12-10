import { RiBold, RiCheckLine, RiItalic, RiLinkM, RiLinkUnlinkM, RiListUnordered } from '@remixicon/react';
import { type ReactNode, type RefObject, useEffect, useState } from 'react';

import { INPUT } from '@/shared-components/input';
import { Tooltip } from '@/shared-components/Tooltip';
import { cn } from '@/utils/cn';

import { applyLink, currentLink, dropLink, linkOf, restoreRange, runTool, saveRange, shortcut, type Tool, toolState, type ToolState } from './format';

const TOOLS: readonly [Exclude<Tool, 'link'>, ReactNode, string][] = [
  ['bold', <RiBold key="b" size={14} aria-hidden />, 'b'],
  ['italic', <RiItalic key="i" size={14} aria-hidden />, 'i'],
  ['list', <RiListUnordered key="l" size={14} aria-hidden />, '']
];

export const TOOL_BUTTON =
  'flex shrink-0 items-center justify-center rounded-control border border-primaryStroke bg-backgroundSecondary text-textSecondary transition-[color,background-color,border-color,transform] duration-100 hover:border-primaryBlue hover:text-textPrimary active:scale-[0.97] motion-reduce:active:scale-100';
const ON = 'border-primaryBlue bg-primaryBlue/10 text-primaryBlue';

const keep = (e: { preventDefault: () => void }) => e.preventDefault();

export interface LinkEdit {
  linking: boolean;
  value: string;
  bad: boolean;
  open: () => void;
  close: () => void;
  save: () => void;
  unlink: () => void;
  type: (v: string) => void;
}

export function useLinkEdit(onChange: () => void): LinkEdit {
  const [range, setRange] = useState<Range | null>(null);
  const [linking, setLinking] = useState(false);
  const [value, setValue] = useState('');
  const [bad, setBad] = useState(false);
  return {
    linking,
    value,
    bad,
    open: () => {
      setRange(saveRange());
      setValue(currentLink());
      setBad(false);
      setLinking(true);
    },
    close: () => {
      setLinking(false);
      restoreRange(range);
    },
    save: () => {
      const url = linkOf(value);
      if (!url) {
        setBad(true);
        return;
      }
      setLinking(false);
      applyLink(range, url);
      onChange();
    },
    unlink: () => {
      setLinking(false);
      dropLink(range);
      onChange();
    },
    type: (v) => {
      setValue(v);
      setBad(false);
    }
  };
}

export function FormatTools({
  state,
  big,
  link,
  onChange,
  boldOnly = false,
  ready
}: {
  state: ToolState;
  big: boolean;
  link: LinkEdit;
  onChange: () => void;
  boldOnly?: boolean;
  ready?: () => void;
}) {
  const size = big ? 'size-11' : 'size-7';
  const tools = boldOnly ? TOOLS.filter(([tool]) => tool === 'bold') : TOOLS;
  const { linking, value, bad, open, save } = link;
  if (linking) {
    return (
      <div className="flex items-center gap-0.5">
        <input
          id="about-format-link"
          autoFocus
          aria-label="link"
          aria-invalid={bad || undefined}
          value={value}
          placeholder="link"
          inputMode="url"
          onChange={(e) => link.type(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              save();
            } else if (e.key === 'Escape') {
              e.preventDefault();
              e.stopPropagation();
              link.close();
            }
          }}
          className={cn(INPUT, 'w-[180px] py-1 text-sm', big ? 'h-11' : 'h-7', bad && 'border-decrease focus:border-decrease')}
        />
        <Tooltip content="save link">
          <button id="about-format-link-save" type="button" aria-label="save link" onPointerDown={keep} onClick={save} className={cn(TOOL_BUTTON, size)}>
            <RiCheckLine size={14} aria-hidden />
          </button>
        </Tooltip>
        <Tooltip content="unlink">
          <button id="about-format-unlink" type="button" aria-label="unlink" onPointerDown={keep} onClick={link.unlink} className={cn(TOOL_BUTTON, size)}>
            <RiLinkUnlinkM size={14} aria-hidden />
          </button>
        </Tooltip>
      </div>
    );
  }
  return (
    <div className="flex items-center gap-0.5">
      {tools.map(([tool, icon, key]) => (
        <Tooltip key={tool} content={key ? `${tool} ${shortcut(key)}` : tool}>
          <button
            id={`about-format-${tool}`}
            type="button"
            aria-label={tool}
            aria-pressed={state[tool]}
            onPointerDown={keep}
            onClick={() => {
              ready?.();
              runTool(tool);
              onChange();
            }}
            className={cn(TOOL_BUTTON, size, state[tool] && ON)}
          >
            {icon}
          </button>
        </Tooltip>
      ))}
      {!boldOnly && (
        <Tooltip content={`link ${shortcut('k')}`}>
          <button
            id="about-format-link-open"
            type="button"
            aria-label="link"
            aria-pressed={state.link}
            onPointerDown={keep}
            onClick={() => {
              ready?.();
              open();
            }}
            className={cn(TOOL_BUTTON, size, state.link && ON)}
          >
            <RiLinkM size={14} aria-hidden />
          </button>
        </Tooltip>
      )}
    </div>
  );
}

const NONE: ToolState = { bold: false, italic: false, list: false, link: false };
const idle = () => undefined;

function richIn(root: HTMLElement | null): HTMLElement | null {
  const node = window.getSelection()?.anchorNode ?? null;
  const el = node instanceof Element ? node : (node?.parentElement ?? null);
  const rich = el?.closest<HTMLElement>('[data-rich]') ?? null;
  return rich && root?.contains(rich) ? rich : null;
}

export function FormatRow({ root, boldOnly, big }: { root: RefObject<HTMLElement | null>; boldOnly: boolean; big: boolean }) {
  const [state, setState] = useState<ToolState>(NONE);
  const link = useLinkEdit(idle);
  useEffect(() => {
    const on = () => setState(richIn(root.current) ? toolState() : NONE);
    document.addEventListener('selectionchange', on);
    return () => document.removeEventListener('selectionchange', on);
  }, [root]);
  const ready = () => {
    if (richIn(root.current)) return;
    const rich = root.current?.querySelector<HTMLElement>('[data-rich][contenteditable]');
    if (!rich) return;
    rich.focus({ preventScroll: true });
    const r = document.createRange();
    r.selectNodeContents(rich);
    r.collapse(false);
    const s = window.getSelection();
    s?.removeAllRanges();
    s?.addRange(r);
  };
  return (
    <div id="about-modal-format" role="toolbar" aria-label="format" className="flex items-center">
      <FormatTools state={state} big={big} link={link} onChange={idle} boldOnly={boldOnly} ready={ready} />
    </div>
  );
}
