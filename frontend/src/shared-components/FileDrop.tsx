import { createContext, type DragEvent, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';

import { carriesMedia, isFileDrag, mediaFiles, type TakeFiles } from '@/infra/file-drop';
import { cn } from '@/utils/cn';

export type DropSink = (take: TakeFiles | null) => void;

export const DropSinkContext = createContext<DropSink | null>(null);

export function useDropSink(): DropSink | null {
  return useContext(DropSinkContext);
}

export function useLatest<T>(value: T) {
  const ref = useRef(value);
  useLayoutEffect(() => {
    ref.current = value;
  });
  return ref;
}

export function useOfferDrop(take: TakeFiles, on: boolean): boolean {
  const sink = useDropSink();
  const latest = useLatest(take);
  useEffect(() => {
    if (!sink || !on) return;
    sink((files) => latest.current(files));
    return () => sink(null);
  }, [sink, on, latest]);
  return sink !== null;
}

export interface FileDropHandlers {
  onDragEnter?: (e: DragEvent) => void;
  onDragOver?: (e: DragEvent) => void;
  onDragLeave?: (e: DragEvent) => void;
  onDrop?: (e: DragEvent) => void;
}

export function useFileDrop(take: TakeFiles | null): { over: boolean; handlers: FileDropHandlers } {
  const [over, setOver] = useState(false);
  const depth = useRef(0);
  const latest = useLatest(take);
  const on = take !== null;

  useEffect(() => {
    if (!over) return;
    const reset = () => {
      depth.current = 0;
      setOver(false);
    };
    window.addEventListener('drop', reset);
    window.addEventListener('dragend', reset);
    return () => {
      window.removeEventListener('drop', reset);
      window.removeEventListener('dragend', reset);
    };
  }, [over]);

  if (!on) return { over: false, handlers: {} };

  return {
    over,
    handlers: {
      onDragEnter: (e) => {
        if (!isFileDrag(e.dataTransfer)) return;
        e.preventDefault();
        depth.current += 1;
        if (carriesMedia(e.dataTransfer)) setOver(true);
      },
      onDragOver: (e) => {
        if (!isFileDrag(e.dataTransfer)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = carriesMedia(e.dataTransfer) ? 'copy' : 'none';
      },
      onDragLeave: (e) => {
        if (!isFileDrag(e.dataTransfer)) return;
        depth.current = Math.max(0, depth.current - 1);
        if (depth.current === 0) setOver(false);
      },
      onDrop: (e) => {
        if (!isFileDrag(e.dataTransfer)) return;
        depth.current = 0;
        setOver(false);
        if (e.defaultPrevented) return;
        e.preventDefault();
        const files = mediaFiles([...e.dataTransfer.files]);
        if (files.length > 0) latest.current?.(files);
      }
    }
  };
}

export function DropTarget({ shown, id, className }: { shown: boolean; id?: string; className?: string }) {
  if (!shown) return null;
  return (
    <div
      id={id}
      data-drop-target=""
      aria-hidden
      className={cn(
        'pointer-events-none absolute inset-0 flex items-center justify-center border-2 border-dashed border-primaryBlue bg-background/70',
        className ?? 'rounded-[inherit]'
      )}
    >
      <span className="rounded-control bg-background px-2 py-0.5 text-sm text-textSecondary">drop to upload</span>
    </div>
  );
}
