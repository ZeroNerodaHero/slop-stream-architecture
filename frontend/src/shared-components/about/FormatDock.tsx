import { RiCheckLine, RiSettings3Line } from '@remixicon/react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';

import { Tooltip } from '@/shared-components/Tooltip';
import { cn } from '@/utils/cn';

import { toolState, type ToolState } from './format';
import { FormatTools, TOOL_BUTTON, useLinkEdit } from './FormatTools';

const NONE: ToolState = { bold: false, italic: false, list: false, link: false };

function useKeyboardInset(): number {
  const [inset, setInset] = useState(0);
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const on = () => setInset(Math.max(0, window.innerHeight - vv.height - vv.offsetTop));
    on();
    vv.addEventListener('resize', on);
    vv.addEventListener('scroll', on);
    return () => {
      vv.removeEventListener('resize', on);
      vv.removeEventListener('scroll', on);
    };
  }, []);
  return inset;
}

const idle = () => undefined;
const keep = (e: { preventDefault: () => void }) => e.preventDefault();

export function FormatDock({ rich, onSettings, onDone }: { rich: boolean; onSettings: () => void; onDone: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const inset = useKeyboardInset();
  const [state, setState] = useState<ToolState>(NONE);
  const link = useLinkEdit(idle);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && !el.matches(':popover-open')) el.showPopover();
  });
  useEffect(() => {
    if (!rich) return;
    const on = () => {
      const node = window.getSelection()?.anchorNode ?? null;
      const el = node instanceof Element ? node : (node?.parentElement ?? null);
      if (el?.closest('[data-rich]')) setState(toolState());
    };
    document.addEventListener('selectionchange', on);
    return () => document.removeEventListener('selectionchange', on);
  }, [rich]);
  return (
    <div
      ref={ref}
      id="about-dock"
      popover="manual"
      role="toolbar"
      aria-label="format"
      style={{ bottom: inset }}
      className="fixed inset-x-0 top-auto m-0 flex w-full max-w-none items-center gap-1 border-0 border-t border-primaryStroke bg-backgroundSecondary px-2 py-1 text-textPrimary"
    >
      {rich && <FormatTools state={state} big link={link} onChange={idle} />}
      <div className="ml-auto flex items-center gap-1">
        <Tooltip content="settings">
          <button id="about-dock-settings" type="button" aria-label="settings" onPointerDown={keep} onClick={onSettings} className={cn(TOOL_BUTTON, 'size-11')}>
            <RiSettings3Line size={16} aria-hidden />
          </button>
        </Tooltip>
        <Tooltip content="done">
          <button id="about-dock-done" type="button" aria-label="done" onPointerDown={keep} onClick={onDone} className={cn(TOOL_BUTTON, 'size-11')}>
            <RiCheckLine size={16} aria-hidden />
          </button>
        </Tooltip>
      </div>
    </div>
  );
}
