import { httpUrl } from '@/infra/about-blocks';

export type Tool = 'bold' | 'italic' | 'list' | 'link';
export type ToolState = Record<Tool, boolean>;

export const IS_MAC = typeof navigator !== 'undefined' && /mac|iphone|ipad/i.test(navigator.userAgent);

export function shortcut(key: string): string {
  return IS_MAC ? `⌘${key}` : `ctrl+${key}`;
}

export function saveRange(): Range | null {
  const s = window.getSelection();
  return s && s.rangeCount > 0 ? s.getRangeAt(0).cloneRange() : null;
}

function hostOf(node: Node | null): HTMLElement | null {
  const el = node instanceof Element ? node : (node?.parentElement ?? null);
  return el?.closest<HTMLElement>('[data-rich]') ?? null;
}

export function restoreRange(r: Range | null) {
  if (!r) return;
  hostOf(r.startContainer)?.focus({ preventScroll: true });
  const s = window.getSelection();
  s?.removeAllRanges();
  s?.addRange(r);
}

function anchorAt(): HTMLAnchorElement | null {
  const n = window.getSelection()?.anchorNode ?? null;
  const el = n instanceof Element ? n : (n?.parentElement ?? null);
  return el?.closest('a') ?? null;
}

export function toolState(): ToolState {
  return {
    bold: document.queryCommandState('bold'),
    italic: document.queryCommandState('italic'),
    list: document.queryCommandState('insertUnorderedList'),
    link: anchorAt() !== null
  };
}

export function runTool(tool: Exclude<Tool, 'link'>) {
  document.execCommand(tool === 'list' ? 'insertUnorderedList' : tool);
}

export function linkOf(raw: string): string | null {
  const v = raw.trim();
  if (!v) return null;
  return httpUrl(v) ?? (/^[\w-]+(\.[\w-]+)+/.test(v) ? httpUrl(`https://${v}`) : null);
}

export function currentLink(): string {
  return anchorAt()?.getAttribute('href') ?? '';
}

export function applyLink(r: Range | null, url: string) {
  restoreRange(r);
  document.execCommand('createLink', false, url);
}

export function dropLink(r: Range | null) {
  restoreRange(r);
  const a = anchorAt();
  if (a && window.getSelection()?.isCollapsed) {
    const whole = document.createRange();
    whole.selectNodeContents(a);
    const s = window.getSelection();
    s?.removeAllRanges();
    s?.addRange(whole);
  }
  document.execCommand('unlink');
}
