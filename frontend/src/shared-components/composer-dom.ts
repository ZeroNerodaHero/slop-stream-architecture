import type { ComposerPiece } from '@/infra/composer-text';
import { emoteSrc } from '@/infra/emote-text';

export const EMOTE_NAME_ATTR = 'data-emote-name';

interface Point {
  node: Node;
  offset: number;
}

export function isComposerEmote(node: Node | null): node is HTMLImageElement {
  return node instanceof HTMLImageElement && node.hasAttribute(EMOTE_NAME_ATTR);
}

function emoteText(img: HTMLImageElement): string {
  return `:${img.getAttribute(EMOTE_NAME_ATTR) ?? ''}:`;
}

function isText(node: Node): node is Text {
  return node.nodeType === Node.TEXT_NODE;
}

function isBlock(node: Node): boolean {
  return node.nodeName === 'DIV' || node.nodeName === 'P';
}

function lastLeaf(root: Node): Node | null {
  let at = root.lastChild;
  while (at && at.lastChild && !isComposerEmote(at)) at = at.lastChild;
  return at;
}

function words(text: Text): string {
  return text.data.replace(/\u00a0/g, ' ');
}

export function wantsTail(value: string): boolean {
  return value === '' || value.endsWith('\n');
}

export function readComposer(root: HTMLElement, stops: readonly Point[] = []): { text: string; offsets: number[] } {
  let out = '';
  const offsets: (number | null)[] = stops.map(() => null);
  const tail = lastLeaf(root);
  const hit = (node: Node, i: number, at: number) => {
    stops.forEach((s, k) => {
      if (offsets[k] === null && s.node === node && s.offset === i) offsets[k] = at;
    });
  };
  const visit = (node: Node) => {
    if (isText(node)) {
      const data = words(node);
      stops.forEach((s, k) => {
        if (offsets[k] === null && s.node === node) offsets[k] = out.length + Math.min(s.offset, data.length);
      });
      out += data;
      return;
    }
    if (isComposerEmote(node)) {
      const piece = emoteText(node);
      stops.forEach((s, k) => {
        if (offsets[k] === null && s.node === node) offsets[k] = out.length + (s.offset > 0 ? piece.length : 0);
      });
      out += piece;
      return;
    }
    if (node.nodeName === 'BR') {
      if (node !== tail) out += '\n';
      return;
    }
    if (!(node instanceof Element)) return;
    if (node !== root && isBlock(node) && out.length > 0 && !out.endsWith('\n')) out += '\n';
    const kids = node.childNodes;
    for (let i = 0; i < kids.length; i++) {
      hit(node, i, out.length);
      const kid = kids[i];
      if (kid) visit(kid);
    }
    hit(node, kids.length, out.length);
  };
  visit(root);
  return { text: out, offsets: offsets.map((o) => Math.min(o ?? out.length, out.length)) };
}

export function flatPieces(root: HTMLElement, value: string): ComposerPiece[] | null {
  const pieces: ComposerPiece[] = [];
  const kids = [...root.childNodes];
  let text = '';
  for (let i = 0; i < kids.length; i++) {
    const kid = kids[i];
    if (!kid) continue;
    if (isText(kid)) {
      text += words(kid);
      continue;
    }
    if (isComposerEmote(kid)) {
      if (text) pieces.push({ kind: 'text', text });
      text = '';
      pieces.push({ kind: 'emote', name: kid.getAttribute(EMOTE_NAME_ATTR) ?? '', id: kid.getAttribute('data-emote') ?? '' });
      continue;
    }
    if (kid.nodeName === 'BR' && i === kids.length - 1) continue;
    return null;
  }
  if (text) pieces.push({ kind: 'text', text });
  if (wantsTail(value) && root.lastChild?.nodeName !== 'BR') return null;
  return pieces;
}

export function paintComposer(root: HTMLElement, pieces: readonly ComposerPiece[], value: string, emoteClass: string) {
  const doc = root.ownerDocument;
  const nodes: Node[] = pieces.map((p) => {
    if (p.kind === 'text') return doc.createTextNode(p.text);
    const img = doc.createElement('img');
    img.src = emoteSrc(p.id);
    img.alt = `:${p.name}:`;
    img.draggable = false;
    img.className = emoteClass;
    img.setAttribute('data-emote', p.id);
    img.setAttribute(EMOTE_NAME_ATTR, p.name);
    return img;
  });
  if (wantsTail(value)) nodes.push(doc.createElement('br'));
  root.replaceChildren(...nodes);
}

export function pointAt(root: HTMLElement, offset: number): Point {
  let left = Math.max(0, offset);
  const kids = root.childNodes;
  for (let i = 0; i < kids.length; i++) {
    const kid = kids[i];
    if (!kid) continue;
    if (isText(kid)) {
      if (left <= kid.data.length) return { node: kid, offset: left };
      left -= kid.data.length;
      continue;
    }
    if (isComposerEmote(kid)) {
      const len = emoteText(kid).length;
      if (left === 0) return { node: root, offset: i };
      if (left < len) return { node: root, offset: i + 1 };
      left -= len;
      continue;
    }
    if (kid.nodeName === 'BR') {
      if (left === 0 || i === kids.length - 1) return { node: root, offset: i };
      left -= 1;
    }
  }
  const last = root.lastChild;
  return { node: root, offset: last?.nodeName === 'BR' ? kids.length - 1 : kids.length };
}

export function selectComposer(root: HTMLElement, start: number, end: number) {
  const sel = root.ownerDocument.getSelection();
  if (!sel) return;
  const a = pointAt(root, Math.min(start, end));
  const b = pointAt(root, Math.max(start, end));
  const range = root.ownerDocument.createRange();
  range.setStart(a.node, a.offset);
  range.setEnd(b.node, b.offset);
  sel.removeAllRanges();
  sel.addRange(range);
}

export function composerSelection(root: HTMLElement): { start: number; end: number } | null {
  const sel = root.ownerDocument.getSelection();
  if (!sel || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return null;
  const [start = 0, end = 0] = readComposer(root, [
    { node: range.startContainer, offset: range.startOffset },
    { node: range.endContainer, offset: range.endOffset }
  ]).offsets;
  return { start, end };
}
