import { RiCloseLine, RiImageLine } from '@remixicon/react';
import { useAtom, useAtomValue } from 'jotai';
import { useRef } from 'react';

import { api } from '@/infra/api';
import {
  addStreamThumb,
  dropThumbUpload,
  removeStreamThumb,
  streamNameAtom,
  streamThumbsAtom,
  thumbBusyAtom,
  thumbStatusAtom,
  thumbUploadAtom,
  thumbUploadedAtom
} from '@/infra/atoms/publish-atoms';
import { openRailAt } from '@/infra/live-dock';
import { uploadBusy } from '@/infra/upload';
import { Button } from '@/shared-components/Button';
import { FOLD_BUTTON } from '@/shared-components/live/Dock';
import { RailSection } from '@/shared-components/live/RailSection';
import { TextNotice } from '@/shared-components/NoticeDialog';
import { Tooltip } from '@/shared-components/Tooltip';
import { UploadProgress } from '@/shared-components/UploadProgress';
import { cn } from '@/utils/cn';

const MOST = 6;

export function ThumbnailsBody() {
  const name = useAtomValue(streamNameAtom);
  const thumbs = useAtomValue(streamThumbsAtom);
  const [thumbStatus, setThumbStatus] = useAtom(thumbStatusAtom);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const full = thumbs.length >= MOST;
  const saving = useAtomValue(thumbBusyAtom);
  const upload = useAtomValue(thumbUploadAtom);
  const uploaded = useAtomValue(thumbUploadedAtom);
  const pending = uploadBusy(upload) && (uploaded === null || !thumbs.includes(uploaded));
  return (
    <div id="thumbs" className="relative flex flex-col gap-2">
      {thumbs.length > 0 || pending ? (
        <ul className="m-0 grid list-none grid-cols-3 gap-1.5 p-0">
          {thumbs.map((id) => (
            <li key={id} className="group/thumb relative">
              <UploadProgress kind="bucket" state={id === uploaded ? upload : null}>
                <img
                  src={api.streamThumbUrl(name, id)}
                  alt=""
                  draggable={false}
                  className="block aspect-video w-full rounded-card border border-primaryStroke object-cover"
                />
              </UploadProgress>
              <Tooltip content="remove">
                <button
                  id={`thumb-remove-${id}`}
                  type="button"
                  aria-label="remove this thumbnail"
                  onClick={() => void removeStreamThumb(id)}
                  className="absolute right-0.5 top-0.5 flex h-5 w-5 items-center justify-center rounded-avatar border border-primaryStroke bg-backgroundSecondary text-textSecondary hover:border-decrease hover:text-decrease focus-visible:border-primaryBlue focus-visible:outline-none"
                >
                  <RiCloseLine aria-hidden size={12} />
                </button>
              </Tooltip>
            </li>
          ))}
          {pending && (
            <li className="relative">
              <UploadProgress kind="bucket" state={upload} onRetry={() => fileRef.current?.click()}>
                <span className="block aspect-video w-full rounded-card border border-primaryStroke" />
              </UploadProgress>
              {upload?.phase === 'fail' && (
                <Tooltip content="remove">
                  <button
                    id="thumb-upload-remove"
                    type="button"
                    aria-label="remove this thumbnail"
                    onClick={dropThumbUpload}
                    className="absolute right-0.5 top-0.5 flex h-5 w-5 items-center justify-center rounded-avatar border border-primaryStroke bg-backgroundSecondary text-textSecondary hover:border-decrease hover:text-decrease focus-visible:border-primaryBlue focus-visible:outline-none"
                  >
                    <RiCloseLine aria-hidden size={12} />
                  </button>
                </Tooltip>
              )}
            </li>
          )}
        </ul>
      ) : (
        <p className="flex h-16 items-center justify-center rounded-card border border-dashed border-secondaryStroke px-3 text-center text-xs text-textTertiary">
          none yet: home shows one frame of the camera
        </p>
      )}
      <div className="flex min-w-0 items-center gap-2">
        <input
          ref={fileRef}
          id="thumb-file"
          type="file"
          accept="image/*"
          className="hidden"
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = '';
            if (file) void addStreamThumb(file);
          }}
        />
        <Tooltip content={full ? `${MOST} pictures at most` : null}>
          <Button
            id="thumb-add"
            size="sm"
            variant="outline"
            className="h-7 min-w-0 flex-1 whitespace-nowrap px-2 py-0 text-xs max-md:min-h-11"
            disabled={full || saving}
            onClick={() => fileRef.current?.click()}
          >
            {thumbs.length > 0 ? 'add another' : 'add a thumbnail'}
          </Button>
        </Tooltip>
      </div>
      <span id="thumbstatus" className="sr-only" aria-live="polite">
        {thumbStatus}
      </span>
      <TextNotice id="thumbstatus-dialog" text={thumbStatus} onClose={() => setThumbStatus('')} />
    </div>
  );
}

export function ThumbnailModule({ strip = false }: { strip?: boolean }) {
  const name = useAtomValue(streamNameAtom);
  const first = useAtomValue(streamThumbsAtom)[0];
  if (strip)
    return (
      <div className="flex flex-col items-center border-b border-primaryStroke pb-2">
        <Tooltip content="thumbnail">
          <button
            id="live-thumb-mini"
            type="button"
            aria-label="open the thumbnail"
            onClick={() => openRailAt('thumbnail')}
            className={cn(FOLD_BUTTON, 'h-6 w-8 overflow-hidden p-0')}
          >
            {first !== undefined ? (
              <img src={api.streamThumbUrl(name, first)} alt="" draggable={false} className="h-full w-full object-cover" />
            ) : (
              <RiImageLine aria-hidden size={14} />
            )}
          </button>
        </Tooltip>
      </div>
    );
  return (
    <RailSection section="thumbnail" id="thumbs-panel" title="thumbnail" className="border-b border-primaryStroke px-3 py-2.5" bodyClassName="pt-2">
      <ThumbnailsBody />
    </RailSection>
  );
}
