import { RiAddLine } from '@remixicon/react';
import { useEffect, useRef, useState } from 'react';

import { api, messageOf } from '@/infra/api';
import { cropNamedPicture } from '@/infra/atoms/crop-atoms';
import { EMOTE_NAME, EMOTE_NAME_RULE, emoteRows, emoteSlots, emoteSrc, type GroupEmote, loadMyEmotes, MAX_EMOTES, rowsThatFit } from '@/infra/emotes';
import { EMOTE_PICTURE } from '@/infra/picture';
import { FADE_MS, HOLD_MS, useUpload } from '@/infra/upload';
import { Button } from '@/shared-components/Button';
import { ConfirmDialog } from '@/shared-components/ConfirmDialog';
import { INPUT } from '@/shared-components/input';
import { TextNotice } from '@/shared-components/NoticeDialog';
import { Tooltip } from '@/shared-components/Tooltip';
import { UploadProgress } from '@/shared-components/UploadProgress';
import { cn } from '@/utils/cn';

export function cleanEmoteName(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[\s-]+/g, '_')
    .replace(/[^a-z0-9_]/g, '')
    .slice(0, 32);
}

function nameFromFile(file: File): string {
  const name = cleanEmoteName(file.name.replace(/\.[^.]*$/, '')).replace(/^_+|_+$/g, '');
  return EMOTE_NAME.test(name) ? name : '';
}

function nameFault(name: string, taken: readonly GroupEmote[], self?: string): string | null {
  if (!EMOTE_NAME.test(name)) return `a name is ${EMOTE_NAME_RULE}`;
  if (taken.some((e) => e.name === name && e.id !== self)) return 'that name is taken in this group';
  return null;
}

const SLOT = 'flex aspect-square min-h-0 w-full items-center justify-center overflow-hidden rounded-card border';
const PRESS = 'transition-[border-color,color,transform] duration-100 active:scale-[0.97] motion-reduce:active:scale-100 focus-visible:outline-none';

export function EmotesSection({ server }: { server: string }) {
  const [emotes, setEmotes] = useState<GroupEmote[] | null>(null);
  const [max, setMax] = useState(MAX_EMOTES);
  const [manage, setManage] = useState(false);
  const [error, setError] = useState('');
  const up = useUpload();
  const uploading = up.state !== null && up.state.phase !== 'done';
  const [picked, setPicked] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null);
  const [deleting, setDeleting] = useState<GroupEmote | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const gridRef = useRef<HTMLUListElement | null>(null);
  const pickedRef = useRef<HTMLDivElement | null>(null);
  const [fit, setFit] = useState(0);
  const loaded = emotes !== null;

  async function load() {
    try {
      const answer = await api.groupEmotes(server);
      setEmotes(answer.emotes);
      setMax(answer.max);
      setManage(answer.manage);
    } catch (err) {
      setError(messageOf(err));
    }
  }

  useEffect(() => {
    let gone = false;
    api.groupEmotes(server).then(
      (answer) => {
        if (gone) return;
        setEmotes(answer.emotes);
        setMax(answer.max);
        setManage(answer.manage);
      },
      (err) => {
        if (!gone) setError(messageOf(err));
      }
    );
    return () => {
      gone = true;
    };
  }, [server]);

  useEffect(() => {
    const grid = gridRef.current;
    if (!grid) return;
    const panel = grid.closest<HTMLElement>('[role="tabpanel"]') ?? grid.parentElement;
    if (!panel) return;
    const measure = () => {
      const bottom = panel.getBoundingClientRect().top + panel.clientTop + panel.clientHeight - parseFloat(getComputedStyle(panel).paddingBottom);
      const top = grid.getBoundingClientRect().top + panel.scrollTop;
      const row = pickedRef.current;
      const below = row ? row.getBoundingClientRect().height + parseFloat(getComputedStyle(grid.parentElement ?? grid).rowGap || '0') : 0;
      setFit(rowsThatFit(bottom - top - below, grid.clientWidth, parseFloat(getComputedStyle(grid).rowGap || '0')));
    };
    const watch = new ResizeObserver(measure);
    watch.observe(panel);
    watch.observe(grid);
    if (pickedRef.current) watch.observe(pickedRef.current);
    return () => watch.disconnect();
  }, [picked, loaded]);

  useEffect(() => {
    if (picked) pickedRef.current?.scrollIntoView({ block: 'nearest' });
  }, [picked]);

  async function act(work: () => Promise<unknown>) {
    setError('');
    try {
      await work();
      await Promise.all([load(), loadMyEmotes()]);
    } catch (err) {
      setError(messageOf(err));
    }
  }

  async function pick(file: File) {
    const list = emotes ?? [];
    setError('');
    const chosen: { picture?: Blob; name?: string } = {};
    const cut = await cropNamedPicture(file, EMOTE_PICTURE, {
      initial: nameFromFile(file),
      clean: cleanEmoteName,
      fault: (name) => nameFault(name, list),
      save: async (picture, name) => {
        chosen.picture = picture;
        chosen.name = name;
      }
    });
    const { picture, name } = chosen;
    if (!cut || !picture || !name) return;
    const sent = await up.run(picture, (onProgress) => api.uploadEmote(server, picture, name, onProgress));
    if (!sent) return;
    await new Promise((done) => setTimeout(done, HOLD_MS + FADE_MS));
    await act(async () => undefined);
  }

  const canAdd = manage && emotes !== null;
  const rows = emoteRows(emotes?.length ?? 0, max, canAdd, fit);
  const slots = emoteSlots(emotes ?? [], max, canAdd, rows);
  const selected = emotes?.find((e) => e.id === picked) ?? null;
  const hasAdd = slots.some((slot) => slot.kind === 'add');
  const editing = selected && renaming?.id === selected.id ? renaming : null;
  const fault = selected && editing && emotes ? nameFault(editing.name, emotes, selected.id) : null;

  return (
    <section id="manage-emotes" className="flex flex-col gap-3">
      <input
        ref={fileRef}
        id="emote-file"
        type="file"
        accept="image/png,image/jpeg,image/webp,image/heic,image/heif,.heic,.heif"
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = '';
          if (file) void pick(file);
        }}
      />
      <p id="emote-error" aria-live="polite" className="sr-only">
        {error}
      </p>
      {!hasAdd && <TextNotice id="emote-error-dialog" text={error} onClose={() => setError('')} />}
      <ul ref={gridRef} id="emote-grid" aria-label="emotes" aria-busy={emotes === null || uploading} className="grid w-full grid-cols-5 gap-2.5">
        {slots.map((slot, i) => {
          if (slot.kind === 'emote') {
            const emote = slot.emote;
            const on = emote.id === picked;
            return (
              <li key={emote.id} className="min-w-0">
                <Tooltip content={`:${emote.name}:`}>
                  <button
                    type="button"
                    data-emote-slot="emote"
                    data-emote={emote.name}
                    aria-label={`:${emote.name}:`}
                    aria-pressed={on}
                    onClick={() => {
                      setRenaming(null);
                      setPicked(on ? null : emote.id);
                    }}
                    className={cn(
                      SLOT,
                      PRESS,
                      'relative bg-backgroundSecondary hover:border-primaryBlue focus-visible:border-primaryBlue',
                      on ? 'border-primaryBlue' : 'border-primaryStroke'
                    )}
                  >
                    <span className="absolute inset-2 flex items-center justify-center">
                      <img src={emoteSrc(emote.id)} alt="" draggable={false} className="h-auto max-h-full w-auto max-w-full rounded-emote" />
                    </span>
                  </button>
                </Tooltip>
              </li>
            );
          }
          if (slot.kind === 'add') {
            return (
              <li key="add" className="min-w-0">
                <UploadProgress
                  kind="ring"
                  round="card"
                  thin
                  state={up.state}
                  onRetry={() => fileRef.current?.click()}
                  previewClassName="object-contain p-2"
                  className="w-full"
                >
                  <Tooltip content={uploading ? null : error || 'add emote'} className={cn(error && 'text-decrease')}>
                    <button
                      type="button"
                      id="emote-add"
                      data-emote-slot={uploading ? 'uploading' : 'add'}
                      aria-label={uploading ? 'uploading the emote' : error ? `add emote: ${error}` : 'add emote'}
                      aria-disabled={uploading}
                      onClick={() => {
                        if (!uploading) fileRef.current?.click();
                      }}
                      className={cn(
                        SLOT,
                        PRESS,
                        error
                          ? 'border-decrease text-decrease'
                          : uploading
                            ? 'border-primaryStroke text-textTertiary'
                            : 'border-primaryStroke text-textTertiary hover:border-primaryBlue hover:text-primaryBlue focus-visible:border-primaryBlue focus-visible:text-primaryBlue'
                      )}
                    >
                      <RiAddLine aria-hidden size={22} />
                    </button>
                  </Tooltip>
                </UploadProgress>
              </li>
            );
          }
          return (
            <li key={`empty-${i}`} aria-hidden data-emote-slot="empty" className="min-w-0">
              <span className={cn(SLOT, 'border-primaryStroke/50')} />
            </li>
          );
        })}
      </ul>
      {selected && manage && (
        <div
          ref={pickedRef}
          id="emote-picked"
          data-emote={selected.name}
          className="flex w-full flex-wrap items-center gap-3 rounded-card border border-primaryStroke px-3 py-2"
        >
          <span className="flex h-8 w-8 shrink-0 items-center justify-center">
            <img src={emoteSrc(selected.id)} alt="" className="h-auto max-h-full w-auto max-w-full rounded-emote" />
          </span>
          {editing ? (
            <form
              className="flex min-w-0 flex-1 flex-wrap items-center gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                if (fault) {
                  setError(fault);
                  return;
                }
                const name = editing.name;
                setRenaming(null);
                if (name !== selected.name) void act(() => api.renameEmote(server, selected.id, name));
              }}
            >
              <label htmlFor={`emote-rename-${selected.id}`} className="sr-only">
                new name for :{selected.name}:
              </label>
              <input
                id={`emote-rename-${selected.id}`}
                value={editing.name}
                onChange={(e) => setRenaming({ id: selected.id, name: cleanEmoteName(e.target.value) })}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    e.preventDefault();
                    e.stopPropagation();
                    setRenaming(null);
                  }
                }}
                placeholder="name"
                maxLength={32}
                autoComplete="off"
                spellCheck={false}
                autoFocus
                aria-describedby={`emote-rename-${selected.id}-hint`}
                className={cn(INPUT, 'w-48 min-w-0 flex-1')}
              />
              <Button type="submit" size="sm" variant="outline" disabled={fault !== null}>
                save
              </Button>
              <Button size="sm" onClick={() => setRenaming(null)}>
                cancel
              </Button>
              <p id={`emote-rename-${selected.id}-hint`} className={cn('w-full text-xs', fault ? 'text-decrease' : 'text-textTertiary')}>
                {fault ?? EMOTE_NAME_RULE}
              </p>
            </form>
          ) : (
            <>
              <span className="min-w-0 flex-1">
                <span className="block truncate font-semibold">:{selected.name}:</span>
                <span className="block truncate text-xs text-textTertiary">{selected.by ? `by ${selected.by}` : 'by a gone account'}</span>
              </span>
              <Button size="sm" data-emote-rename={selected.name} onClick={() => setRenaming({ id: selected.id, name: selected.name })}>
                rename
              </Button>
              <Button size="sm" variant="outline-danger" data-emote-delete={selected.name} onClick={() => setDeleting(selected)}>
                delete
              </Button>
            </>
          )}
        </div>
      )}
      {deleting && (
        <ConfirmDialog
          id="emote-delete-confirm"
          title={`delete :${deleting.name}:?`}
          message="old lines show :name:, reactions go."
          yes="delete"
          onYes={() => {
            const emote = deleting;
            setDeleting(null);
            setPicked(null);
            void act(() => api.deleteEmote(server, emote.id));
          }}
          onNo={() => setDeleting(null)}
        />
      )}
    </section>
  );
}
