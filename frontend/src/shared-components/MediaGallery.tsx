import { type ReactNode, useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { type MediaLine, mediaKey, mediaOf, stepIn } from '@/infra/media-gallery';
import { type OpenMedia, OpenMediaContext } from '@/shared-components/media-context';
import { MediaView } from '@/shared-components/MediaView';

export function MediaGallery({ line, children }: { line: MediaLine; children: ReactNode }) {
  const { from, avatar, at: sent, images, video, call } = line;
  const items = useMemo(() => mediaOf({ from, avatar, at: sent, images, video, call }), [from, avatar, sent, images, video, call]);
  const [view, setView] = useState<{ key: string; shown: readonly string[] } | null>(null);
  const latest = useRef(items);
  useLayoutEffect(() => {
    latest.current = items;
  }, [items]);
  const open = useCallback<OpenMedia>((key, shown = []) => {
    if (!latest.current.some((item) => mediaKey(item) === key)) return false;
    setView({ key, shown });
    return true;
  }, []);
  const at = useMemo(() => (view ? items.findIndex((item) => mediaKey(item) === view.key) : -1), [items, view]);
  return (
    <OpenMediaContext.Provider value={open}>
      {children}
      {view &&
        at >= 0 &&
        createPortal(
          <MediaView
            items={items}
            at={at}
            shown={view.shown}
            onStep={items.length < 2 ? undefined : (by) => setView((cur) => (cur ? { ...cur, key: stepIn(items, cur.key, by) ?? cur.key } : cur))}
            onClose={() => setView(null)}
          />,
          document.body
        )}
    </OpenMediaContext.Provider>
  );
}
