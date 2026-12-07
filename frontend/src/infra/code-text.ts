export interface CodePiece {
  code: string;
  block: boolean;
  lang?: string;
}

export type CodePart = string | CodePiece;

const LANG_LINE = /^([\w+#.-]{1,24})[ \t]*\n/;

function runAt(text: string, at: number): number {
  let end = at;
  while (text[end] === '`') end += 1;
  return end - at;
}

function closeOf(text: string, from: number, n: number): number {
  let at = text.indexOf('`', from);
  while (at !== -1) {
    const run = runAt(text, at);
    if (run === n) return at;
    at = text.indexOf('`', at + run);
  }
  return -1;
}

function inlineOf(inner: string): CodePiece | null {
  if (inner.trim() === '') return null;
  const code = inner.length > 2 && inner.startsWith(' ') && inner.endsWith(' ') ? inner.slice(1, -1) : inner;
  return { code, block: false };
}

function blockOf(inner: string): CodePiece | null {
  const tag = LANG_LINE.exec(inner);
  let body = tag ? inner.slice(tag[0].length) : inner.replace(/^[ \t]*\n/, '');
  body = body.replace(/\n[ \t]*$/, '');
  if (body.trim() === '') return null;
  return tag?.[1] ? { code: body, block: true, lang: tag[1].toLowerCase() } : { code: body, block: true };
}

export function splitCode(text: string): CodePart[] {
  if (!text.includes('`')) return [text];
  const parts: CodePart[] = [];
  let plain = '';
  let afterBlock = false;
  let i = 0;
  const flush = (block: boolean) => {
    let words = plain;
    if (afterBlock) words = words.replace(/^\n/, '');
    if (block) words = words.replace(/\n$/, '');
    if (words) parts.push(words);
    plain = '';
  };
  while (i < text.length) {
    const at = text.indexOf('`', i);
    if (at === -1) {
      plain += text.slice(i);
      break;
    }
    plain += text.slice(i, at);
    const n = runAt(text, at);
    const close = closeOf(text, at + n, n);
    if (close === -1) {
      if (n >= 3) {
        plain += text.slice(at);
        break;
      }
      plain += text.slice(at, at + n);
      i = at + n;
      continue;
    }
    const inner = text.slice(at + n, close);
    const piece = n >= 3 ? blockOf(inner) : inlineOf(inner);
    if (!piece) {
      plain += text.slice(at, close + n);
      i = close + n;
      continue;
    }
    flush(piece.block);
    parts.push(piece);
    afterBlock = piece.block;
    i = close + n;
  }
  flush(false);
  return parts.length === 0 ? [''] : parts;
}

export function hasCode(parts: readonly CodePart[]): boolean {
  return parts.some((p) => typeof p !== 'string');
}

export function codeFree(text: string): string {
  const parts = splitCode(text);
  return hasCode(parts) ? parts.map((p) => (typeof p === 'string' ? p : ' ')).join('') : text;
}

export function trimBlankLines(text: string): string {
  const kept = text.replace(/^(?:[^\S\n]*\n)+/, '').trimEnd();
  return kept.includes('\n') ? kept : kept.trimStart();
}

export function unfence(text: string, plain: (words: string) => string = (words) => words): string {
  const parts = splitCode(text);
  if (!hasCode(parts)) return plain(text);
  return parts
    .map((p, i) => {
      if (typeof p === 'string') return plain(p);
      if (!p.block) return p.code;
      return `${i > 0 ? '\n' : ''}${p.code}${i < parts.length - 1 ? '\n' : ''}`;
    })
    .join('');
}
