export type ComposerPiece = { kind: 'text'; text: string } | { kind: 'emote'; name: string; id: string };

export interface ComposerSnap {
  value: string;
  start: number;
  end: number;
}

export interface ComposerHistory {
  past: ComposerSnap[];
  future: ComposerSnap[];
  at: number;
}

export const HISTORY_GAP_MS = 800;
export const HISTORY_MAX = 100;

const TYPED = /(<?):([a-z0-9_]{2,32}):/g;

export function parseComposer(text: string, ids: ReadonlyMap<string, string>): ComposerPiece[] {
  const pieces: ComposerPiece[] = [];
  let words = '';
  let at = 0;
  if (ids.size > 0 && text.includes(':')) {
    for (const m of text.matchAll(TYPED)) {
      const name = m[2] ?? '';
      const id = m[1] ? undefined : ids.get(name);
      if (!id) continue;
      words += text.slice(at, m.index);
      if (words) pieces.push({ kind: 'text', text: words });
      words = '';
      pieces.push({ kind: 'emote', name, id });
      at = m.index + m[0].length;
    }
  }
  words += text.slice(at);
  if (words) pieces.push({ kind: 'text', text: words });
  return pieces;
}

export function pieceLength(piece: ComposerPiece): number {
  return piece.kind === 'text' ? piece.text.length : piece.name.length + 2;
}

export function serializePieces(pieces: readonly ComposerPiece[]): string {
  return pieces.map((p) => (p.kind === 'text' ? p.text : `:${p.name}:`)).join('');
}

export function piecesKey(pieces: readonly ComposerPiece[]): string {
  return pieces.map((p) => (p.kind === 'text' ? `t${p.text.length}:${p.text}` : `e${p.id}:${p.name}`)).join('\u0000');
}

export function emoteSpans(pieces: readonly ComposerPiece[]): { start: number; end: number; name: string; id: string }[] {
  const spans: { start: number; end: number; name: string; id: string }[] = [];
  let at = 0;
  for (const p of pieces) {
    const len = pieceLength(p);
    if (p.kind === 'emote') spans.push({ start: at, end: at + len, name: p.name, id: p.id });
    at += len;
  }
  return spans;
}

export function snapOffset(pieces: readonly ComposerPiece[], offset: number, toward: 'start' | 'end' = 'end'): number {
  for (const span of emoteSpans(pieces)) {
    if (offset > span.start && offset < span.end) return toward === 'start' ? span.start : span.end;
  }
  return offset;
}

export function emoteEndingAt(pieces: readonly ComposerPiece[], offset: number): { start: number; end: number } | null {
  return emoteSpans(pieces).find((s) => s.end === offset) ?? null;
}

export function emoteStartingAt(pieces: readonly ComposerPiece[], offset: number): { start: number; end: number } | null {
  return emoteSpans(pieces).find((s) => s.start === offset) ?? null;
}

export function fitInsert(value: string, start: number, end: number, text: string, max?: number): string {
  if (max === undefined || max < 0) return text;
  const room = Math.max(0, max - (value.length - (end - start)));
  if (text.length <= room) return text;
  let cut = text.slice(0, room);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return cut;
}

export function replaceText(value: string, start: number, end: number, text: string, max?: number): ComposerSnap {
  const from = Math.max(0, Math.min(start, end, value.length));
  const to = Math.min(value.length, Math.max(start, end));
  const put = fitInsert(value, from, to, text, max);
  const next = value.slice(0, from) + put + value.slice(to);
  return { value: next, start: from + put.length, end: from + put.length };
}

export function deleteAround(pieces: readonly ComposerPiece[], value: string, caret: number, back: boolean): ComposerSnap | null {
  const span = back ? emoteEndingAt(pieces, caret) : emoteStartingAt(pieces, caret);
  if (!span) return null;
  return { value: value.slice(0, span.start) + value.slice(span.end), start: span.start, end: span.start };
}

export function emptyHistory(): ComposerHistory {
  return { past: [], future: [], at: 0 };
}

export function recordEdit(h: ComposerHistory, before: ComposerSnap, now: number, force = false): ComposerHistory {
  const last = h.past[h.past.length - 1];
  const fresh = force || now - h.at > HISTORY_GAP_MS || !last;
  const past = fresh && last?.value !== before.value ? [...h.past, before].slice(-HISTORY_MAX) : h.past;
  return { past, future: [], at: now };
}

export function undoEdit(h: ComposerHistory, current: ComposerSnap): { history: ComposerHistory; snap: ComposerSnap } | null {
  let past = h.past;
  let snap = past[past.length - 1];
  while (snap && snap.value === current.value) {
    past = past.slice(0, -1);
    snap = past[past.length - 1];
  }
  if (!snap) return null;
  return { history: { past: past.slice(0, -1), future: [...h.future, current], at: 0 }, snap };
}

export function redoEdit(h: ComposerHistory, current: ComposerSnap): { history: ComposerHistory; snap: ComposerSnap } | null {
  const snap = h.future[h.future.length - 1];
  if (!snap) return null;
  return { history: { past: [...h.past, current], future: h.future.slice(0, -1), at: 0 }, snap };
}

export function plainPaste(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}
