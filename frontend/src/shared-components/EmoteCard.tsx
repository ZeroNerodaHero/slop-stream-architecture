import { useAtomValue } from 'jotai';
import { Link } from 'react-router-dom';

import { groupColorsAtom, groupIconsAtom } from '@/infra/atoms/groups-atoms';
import { paletteAtom } from '@/infra/atoms/settings-atoms';
import { type Emote, emoteCardWords, emoteSrc } from '@/infra/emotes';
import { emoteGroupInk } from '@/infra/group-ink';
import { groupTitle } from '@/shared-components/group-card';
import { GroupMark } from '@/shared-components/GroupMark';
import { cn } from '@/utils/cn';

export const EMOTE_TIP = 'w-auto max-w-[calc(100vw-16px)] whitespace-normal p-0 text-sm font-normal';
const ROW = 'flex min-w-0 items-center gap-1.5';

export function EmoteCard({ id, name, info, link = false, phone = false }: { id: string; name: string; info: Emote | null | undefined; link?: boolean; phone?: boolean }) {
  const words = emoteCardWords(name, info);
  const colors = useAtomValue(groupColorsAtom);
  const icons = useAtomValue(groupIconsAtom);
  const palette = useAtomValue(paletteAtom);
  const group = words.group;
  const badge = info?.badge && info.badge.name === group ? info.badge : null;
  const color = group ? (colors.get(group) ?? badge?.color ?? null) : null;
  const icon = group ? (icons.has(group) ? icons.get(group) : badge?.icon) : undefined;
  const ink = emoteGroupInk(color, palette.backgroundSecondary);
  const from = group ? (
    <>
      <GroupMark name={group} color={color ?? 'rgb(var(--text-tertiary))'} icon={icon} className="h-4 w-4 rounded-avatar text-[9px] leading-none" />
      <span className={cn('min-w-0 truncate text-[13px] font-semibold leading-[18px] group-hover/from:brightness-125', !ink && 'text-textPrimary')} style={ink ? { color: ink } : undefined}>
        {groupTitle(badge ?? { name: group })}
      </span>
    </>
  ) : null;
  return (
    <span data-emote-card className={cn('flex', phone ? 'w-full' : 'w-[242px]')}>
      <span aria-hidden data-emote-strip className="w-1 shrink-0" style={{ backgroundColor: color ?? 'rgb(var(--primary-stroke))' }} />
      <span className="flex min-w-0 flex-1 items-center gap-3 px-3 py-2.5">
        <span className={cn('flex shrink-0 items-center justify-center', phone ? 'h-16 w-16' : 'h-12 w-12')}>
          <img src={emoteSrc(info?.id ?? id)} alt="" draggable={false} className="h-auto max-h-full w-auto max-w-full rounded-emote" />
        </span>
        <span className="flex min-w-0 flex-col gap-1">
          <span className="text-[15px] font-semibold leading-5 text-textPrimary [overflow-wrap:anywhere]">{words.name}</span>
          {from && words.href && link && (
            <Link
              to={words.href}
              data-emote-from={group}
              className={cn(ROW, 'group/from -mx-1 rounded-control border border-transparent px-1 no-underline outline-none focus-visible:border-primaryBlue', phone && 'min-h-11')}
            >
              {from}
            </Link>
          )}
          {from && !link && (
            <span data-emote-from={group} className={ROW}>
              {from}
            </span>
          )}
        </span>
      </span>
    </span>
  );
}
