import { useQueryClient } from '@tanstack/react-query';
import { useAtomValue } from 'jotai';
import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type MouseEvent, type PointerEvent } from 'react';
import { useNavigate } from 'react-router-dom';

import { api } from '@/infra/api';
import { cropPicture } from '@/infra/atoms/crop-atoms';
import { createGroup, groupsBusyAtom, groupsStatusAtom } from '@/infra/atoms/groups-atoms';
import { cleanName, isValidName } from '@/infra/names';
import { GROUP_BANNER, GROUP_ICON } from '@/infra/picture';
import { clickInput, FADE_MS, HOLD_MS, type Upload, useUpload } from '@/infra/upload';
import { Badge } from '@/shared-components/Badge';
import { Button } from '@/shared-components/Button';
import { GROUP_SWATCHES, GroupColorPick, GroupTextPick } from '@/shared-components/GroupColorPick';
import { GroupSharePreview } from '@/shared-components/GroupSharePreview';
import { GroupMark } from '@/shared-components/GroupMark';
import { INPUT } from '@/shared-components/input';
import { SHEET_DIALOG, SheetGrab, focusOnOpen, useSheetBack } from '@/shared-components/MobileSheet';
import { PicturePick } from '@/shared-components/PicturePick';
import { UploadProgress } from '@/shared-components/UploadProgress';
import { SECTION_TITLE } from '@/shared-components/user-modal/parts';
import { VisibilityToggle } from '@/shared-components/VisibilityToggle';
import { cn } from '@/utils/cn';

const MAX_BADGE_CHARS = 12;
const MAX_ABOUT_CHARS = 200;
const COLOR_ROW_LABEL = 'w-20 shrink-0 text-sm text-textSecondary max-md:w-full';

interface Picked {
  blob: Blob;
  url: string;
}

export function MakeGroupDialog({ onClose, initialName = '' }: { onClose: () => void; initialName?: string }) {
  const busy = useAtomValue(groupsBusyAtom);
  const status = useAtomValue(groupsStatusAtom);
  const qc = useQueryClient();
  const navigate = useNavigate();
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const pressedBackdrop = useRef(false);
  const [name, setName] = useState(() => cleanName(initialName));
  const [badge, setBadge] = useState('');
  const [color, setColor] = useState<string>(GROUP_SWATCHES[0].hex);
  const [ink, setInk] = useState<string | null>(null);
  const [about, setAbout] = useState('');
  const [isPublic, setPublic] = useState(true);
  const [icon, setIcon] = useState<Picked | null>(null);
  const [banner, setBanner] = useState<Picked | null>(null);
  const [sending, setSending] = useState(false);
  const [spoke, setSpoke] = useState(false);
  const iconUp = useUpload();
  const bannerUp = useUpload();
  const made = useRef<string | null>(null);
  const saved = useRef({ icon: false, banner: false });
  const clean = cleanName(name);
  const badgeChars = [...badge.trim()].length;
  const ok = isValidName(clean) && badgeChars >= 1 && badgeChars <= MAX_BADGE_CHARS;

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || dialog.open) return;
    dialog.showModal();
    focusOnOpen(dialog, '#groups-make-name');
    return () => {
      if (dialog.open) dialog.close();
    };
  }, []);

  useEffect(() => {
    if (!icon) return;
    return () => URL.revokeObjectURL(icon.url);
  }, [icon]);
  useEffect(() => {
    if (!banner) return;
    return () => URL.revokeObjectURL(banner.url);
  }, [banner]);

  async function pick(file: File, kind: 'icon' | 'banner') {
    const blob = await cropPicture(file, kind === 'icon' ? GROUP_ICON : GROUP_BANNER);
    if (!blob) return;
    const picked = { blob, url: URL.createObjectURL(blob) };
    saved.current[kind] = false;
    if (kind === 'icon') {
      iconUp.clear();
      setIcon(picked);
    } else {
      bannerUp.clear();
      setBanner(picked);
    }
  }

  async function send(up: Upload, kind: 'icon' | 'banner', group: string, picked: Picked | null): Promise<boolean> {
    if (!picked || saved.current[kind]) return true;
    const done = await up.run<unknown>(null, (onProgress) =>
      kind === 'icon' ? api.saveGroupIcon(group, picked.blob, onProgress) : api.saveGroupBanner(group, picked.blob, onProgress)
    );
    saved.current[kind] = done !== null;
    return done !== null;
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!ok || busy || sending) return;
    setSpoke(true);
    setSending(true);
    if (made.current === null) {
      const group = await createGroup({ name: clean, badge: badge.trim(), color, text_color: ink, about: about.trim(), public: isPublic });
      if (!group) {
        setSending(false);
        return;
      }
      made.current = group.name;
    }
    const group = made.current;
    const uploads = (icon !== null && !saved.current.icon) || (banner !== null && !saved.current.banner);
    const sent = await Promise.all([send(iconUp, 'icon', group, icon), send(bannerUp, 'banner', group, banner)]);
    if (sent.includes(false)) {
      setSending(false);
      return;
    }
    if (uploads) await new Promise((done) => setTimeout(done, HOLD_MS + FADE_MS));
    await qc.invalidateQueries({ queryKey: ['explore'] });
    onClose();
    navigate(`/groups/${group}`);
  }

  const onPointerDown = (e: PointerEvent<HTMLDialogElement>) => {
    pressedBackdrop.current = e.target === e.currentTarget;
  };
  const onClick = (e: MouseEvent<HTMLDialogElement>) => {
    if (pressedBackdrop.current && e.target === e.currentTarget) onClose();
  };
  useSheetBack(onClose);

  return (
    <dialog
      ref={dialogRef}
      id="groups-make"
      data-sheet=""
      aria-labelledby="groups-make-title"
      onPointerDown={onPointerDown}
      onClick={onClick}
      onClose={onClose}
      className={cn(
        'm-auto max-h-[calc(100dvh-2rem)] w-[min(520px,calc(100vw-3rem))] overflow-y-auto md:rounded-panel border border-primaryStroke bg-backgroundSecondary px-4 py-3 text-base text-textPrimary backdrop:bg-black/60',
        SHEET_DIALOG
      )}
    >
      <SheetGrab onDismiss={onClose} />
      <form onSubmit={(e) => void submit(e)} className="flex flex-col gap-3">
        <h2 id="groups-make-title" className="border-l-4 border-primaryBlue pl-3 text-lg font-semibold leading-tight text-textPrimary">
          create group
        </h2>
        <div className="relative mb-7">
          <div
            id="groups-make-banner"
            className="group/banner relative h-28 overflow-hidden rounded-card border border-primaryStroke"
            style={{ backgroundColor: color }}
          >
            <UploadProgress kind="bucket" state={bannerUp.state} onRetry={() => clickInput('groups-make-banner-pick')} className="h-full">
              {banner && <img src={banner.url} alt="" className="h-full w-full object-cover" />}
              <PicturePick
                id="groups-make-banner-pick"
                label={banner ? 'change banner' : 'add a banner'}
                reveal="group-hover/banner:opacity-100"
                shape="card"
                className="inset-0"
                onPick={(file) => void pick(file, 'banner')}
              />
            </UploadProgress>
          </div>
          <div className="absolute -bottom-8 left-4 flex">
            <UploadProgress kind="ring" state={iconUp.state} onRetry={() => clickInput('groups-make-icon-pick')} className="group/icon flex">
              <GroupMark
                id="groups-make-icon"
                name={clean || 'new'}
                color={color}
                src={icon?.url}
                ink={ink}
                className="h-16 w-16 rounded-avatar border-4 border-backgroundSecondary text-2xl"
              />
              <PicturePick
                id="groups-make-icon-pick"
                label={icon ? 'change picture' : 'add a picture'}
                reveal="group-hover/icon:opacity-100"
                shape="avatar"
                className="inset-1"
                icon={22}
                onPick={(file) => void pick(file, 'icon')}
              />
            </UploadProgress>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <input
            id="groups-make-name"
            value={name}
            onChange={(e) =>
              setName(
                e.target.value
                  .toLowerCase()
                  .replace(/[^a-z0-9_-]/g, '')
                  .slice(0, 32)
              )
            }
            placeholder="name"
            maxLength={32}
            autoComplete="off"
            aria-label="group name"
            className={cn(INPUT, 'min-w-0 flex-1')}
          />
          <input
            id="groups-make-badge"
            value={badge}
            onChange={(e) => setBadge(e.target.value)}
            placeholder="badge"
            maxLength={MAX_BADGE_CHARS}
            autoComplete="off"
            aria-label="badge"
            className={cn(INPUT, 'min-w-0 max-w-40 flex-1')}
          />
        </div>
        <input
          id="groups-make-about"
          value={about}
          onChange={(e) => setAbout(e.target.value)}
          placeholder="about"
          maxLength={MAX_ABOUT_CHARS}
          autoComplete="off"
          aria-label="about"
          className={INPUT}
        />
        <div className="flex flex-wrap items-center gap-1.5">
          <span className={COLOR_ROW_LABEL}>primary</span>
          <GroupColorPick id="groups-make-color" value={color} onChange={setColor} />
          <Badge group={{ name: clean || 'new', badge: badge.trim() || 'badge', color, text_color: ink }} src={icon?.url} preview size="md" className="ml-auto" />
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <span className={COLOR_ROW_LABEL}>secondary</span>
          <GroupTextPick id="groups-make-text-color" value={ink} background={color} onChange={setInk} />
        </div>
        <div className="flex w-full flex-col gap-1.5">
          <span className={SECTION_TITLE}>share</span>
          <GroupSharePreview
            id="groups-make-share-preview"
            slug={`${clean || 'new'}-0000`}
            title={clean || 'new'}
            color={color}
            textColor={ink}
            members={1}
            about={about}
            iconSrc={icon?.url ?? null}
            banner={banner?.url ?? null}
          />
        </div>
        <div className="flex items-center justify-between gap-3">
          <VisibilityToggle isPublic={isPublic} onChange={setPublic} ids={['groups-make-public', 'groups-make-private']} />
          <span className="flex items-center gap-3">
            <Button size="sm" onClick={onClose}>
              cancel
            </Button>
            <Button id="groups-make-submit" type="submit" variant="primary" className="px-3 py-1.5 text-sm" disabled={!ok || busy || sending}>
              {sending ? 'making…' : 'make it'}
            </Button>
          </span>
        </div>
        {spoke && status && (
          <p id="groups-make-status" className="text-sm text-textSecondary">
            {status}
          </p>
        )}
      </form>
    </dialog>
  );
}
