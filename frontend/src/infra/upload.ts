import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

export type UploadPhase = 'up' | 'ok' | 'fail' | 'done';

export interface UploadState {
  id: number;
  previewUrl: string | null;
  sent: number;
  phase: UploadPhase;
  error?: string;
  fullAt?: number;
}

export type UploadShape = 'block' | 'soft' | 'bubble';
export type UploadRound = 'avatar' | 'emote' | 'card' | 'control' | 'panel' | 'square';

export const SENT_SHARE = 0.9;
export const CREEP_TO = 0.95;
export const CREEP_MS = 3000;
export const HOLD_MS = 1000;
export const FADE_MS = 400;
export const UPLOAD_FAILED = 'upload failed';

export function creep(ms: number): number {
  const t = Math.min(Math.max(ms / CREEP_MS, 0), 1);
  return 1 - (1 - t) ** 3;
}

export function shownProgress(phase: UploadPhase, sent: number, sinceFullMs: number | null = null): number {
  if (phase !== 'up') return 1;
  const bytes = Math.min(Math.max(sent, 0), 1) * SENT_SHARE;
  if (sent < 1 || sinceFullMs === null) return bytes;
  return SENT_SHARE + (CREEP_TO - SENT_SHARE) * creep(sinceFullMs);
}

export function forward(before: number, now: number): number {
  return Math.max(before, now);
}

export function ringRadius(shape: UploadShape, round: UploadRound, offsetPx: number): string {
  if (shape === 'block' || round === 'square') return '0px';
  return `calc(var(--r-${round}) + ${offsetPx}px)`;
}

export function ringCap(shape: UploadShape): 'round' | 'butt' {
  return shape === 'bubble' ? 'round' : 'butt';
}

export function ringDash(p: number): string {
  return `${Math.min(Math.max(p, 0), 1) * 100} 200`;
}

export function bucketLevel(p: number): string {
  return `${(1 - Math.min(Math.max(p, 0), 1)) * 100}%`;
}

export function uploadError(err: unknown): string {
  const said = err instanceof Error ? err.message.trim() : typeof err === 'string' ? err.trim() : '';
  return said || UPLOAD_FAILED;
}

export function uploadBusy(state: UploadState | null | undefined): boolean {
  return state !== null && state !== undefined && state.phase !== 'done';
}

export function sentAfter(state: UploadState, sent: number, now: number): UploadState {
  if (state.phase !== 'up') return state;
  const next = Math.max(state.sent, Math.min(Math.max(sent, 0), 1));
  if (next === state.sent) return state;
  return { ...state, sent: next, fullAt: next >= 1 ? (state.fullAt ?? now) : state.fullAt };
}

export function clickInput(id: string): void {
  document.getElementById(id)?.click();
}

export type Send<T> = (onProgress: (sent: number) => void) => Promise<T>;
export type UploadWrite = (change: (state: UploadState | null) => UploadState | null) => void;

export interface UploadSlot {
  id: number;
  url: string | null;
  timer: ReturnType<typeof setTimeout> | null;
}

let uploadCount = 0;

export function uploadSlot(): UploadSlot {
  return { id: 0, url: null, timer: null };
}

export function dropUpload(slot: UploadSlot): void {
  if (slot.timer !== null) clearTimeout(slot.timer);
  if (slot.url) URL.revokeObjectURL(slot.url);
  slot.timer = null;
  slot.url = null;
  slot.id = ++uploadCount;
}

export async function trackUpload<T>(slot: UploadSlot, write: UploadWrite, preview: Blob | null, send: Send<T>): Promise<T | null> {
  dropUpload(slot);
  const id = slot.id;
  slot.url = preview ? URL.createObjectURL(preview) : null;
  const url = slot.url;
  const mine = (change: (s: UploadState) => UploadState | null) => write((s) => (s && s.id === id ? change(s) : s));
  write(() => ({ id, previewUrl: url, sent: 0, phase: 'up' }));
  try {
    const out = await send((sent) => {
      if (slot.id === id) mine((s) => sentAfter(s, sent, Date.now()));
    });
    if (slot.id === id) {
      mine((s) => ({ ...s, sent: 1, phase: 'ok' }));
      slot.timer = setTimeout(() => {
        if (slot.id !== id) return;
        slot.timer = null;
        if (slot.url) URL.revokeObjectURL(slot.url);
        slot.url = null;
        mine(() => ({ id, previewUrl: null, sent: 1, phase: 'done' }));
      }, HOLD_MS + FADE_MS);
    }
    return out;
  } catch (err) {
    if (slot.id === id) mine((s) => ({ ...s, phase: 'fail', error: uploadError(err) }));
    return null;
  }
}

export interface Uploads {
  states: Readonly<Record<string, UploadState>>;
  run: <T>(key: string, preview: Blob | null, send: Send<T>) => Promise<T | null>;
  clear: (key: string) => void;
}

export interface Upload {
  state: UploadState | null;
  run: <T>(preview: Blob | null, send: Send<T>) => Promise<T | null>;
  clear: () => void;
}

export function useUploads(): Uploads {
  const [states, setStates] = useState<Record<string, UploadState>>({});
  const slots = useRef(new Map<string, UploadSlot>());

  useEffect(() => {
    const all = slots.current;
    return () => {
      for (const slot of all.values()) dropUpload(slot);
      all.clear();
    };
  }, []);

  const run = useCallback(<T>(key: string, preview: Blob | null, send: Send<T>): Promise<T | null> => {
    let slot = slots.current.get(key);
    if (!slot) {
      slot = uploadSlot();
      slots.current.set(key, slot);
    }
    const write: UploadWrite = (change) =>
      setStates((all) => {
        const before = all[key] ?? null;
        const after = change(before);
        if (after === before) return all;
        const next = { ...all };
        if (after) next[key] = after;
        else delete next[key];
        return next;
      });
    return trackUpload(slot, write, preview, send);
  }, []);

  const clear = useCallback((key: string) => {
    const slot = slots.current.get(key);
    if (slot) dropUpload(slot);
    setStates((all) => {
      if (!(key in all)) return all;
      const next = { ...all };
      delete next[key];
      return next;
    });
  }, []);

  return useMemo(() => ({ states, run, clear }), [states, run, clear]);
}

export function useUpload(): Upload {
  const { states, run, clear } = useUploads();
  return useMemo(
    () => ({
      state: states[''] ?? null,
      run: <T>(preview: Blob | null, send: Send<T>) => run<T>('', preview, send),
      clear: () => clear('')
    }),
    [states, run, clear]
  );
}
