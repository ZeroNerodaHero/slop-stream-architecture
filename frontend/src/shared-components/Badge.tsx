import { RiUserLine } from '@remixicon/react';
import { useAtomValue } from 'jotai';

import { type GroupBadge, groupImage } from '@/infra/api';
import { BOT_GROUP } from '@/infra/atoms/chat-atoms';
import { groupColorsAtom, groupIconsAtom, groupInksAtom } from '@/infra/atoms/groups-atoms';
import { groupInk } from '@/infra/group-ink';
import { cn } from '@/utils/cn';
import { compactCount } from '@/utils/count';
import { groupTitle, memberWords } from '@/shared-components/group-card';
import { GroupMark } from '@/shared-components/GroupMark';
import { Tooltip } from '@/shared-components/Tooltip';

const MARK = { xs: 'h-3.5 w-3.5 text-[9px] leading-none', sm: 'h-4 w-4 text-[10px] leading-none', md: 'h-6 w-6 text-xs leading-none' };
const PILL = { xs: 'text-[10px] leading-[14px]', sm: undefined, md: 'px-1.5 leading-6' };

interface BadgeProps {
  group: GroupBadge;
  src?: string | null;
  card?: boolean;
  preview?: boolean;
  bare?: boolean;
  size?: 'xs' | 'sm' | 'md';
  id?: string;
  className?: string;
}

export function Badge({ group: carried, src, card, preview, bare, size = 'sm', id, className }: BadgeProps) {
  const icons = useAtomValue(groupIconsAtom);
  const icon = icons.has(carried.name) ? icons.get(carried.name) : carried.icon;
  const heard = useAtomValue(groupColorsAtom).get(carried.name);
  const heardInk = useAtomValue(groupInksAtom).get(carried.name);
  const colored = !preview && heard && heard !== carried.color ? { ...carried, color: heard } : carried;
  const group = !preview && heardInk !== undefined && heardInk !== (colored.text_color ?? null) ? { ...colored, text_color: heardInk } : colored;
  const pill = (
    <span
      id={id}
      data-group={group.name}
      tabIndex={card ? 0 : undefined}
      aria-label={card ? `group ${groupTitle(group)}` : undefined}
      className={cn('inline-flex items-center overflow-hidden rounded-control align-middle', card && 'cursor-default', className)}
    >
      <GroupMark name={group.name} color={group.color} icon={icon} src={src} ink={group.text_color} className={MARK[size]} />
      {(!bare || group.badge) && <Pill group={group} className={PILL[size]} />}
    </span>
  );
  if (bare) return pill;
  if (!card) return <Tooltip content={`in the group ${groupTitle(group)}`}>{pill}</Tooltip>;
  return (
    <Tooltip content={<GroupCard group={group} icon={icon} />} beside className="w-[340px] max-w-[calc(100vw-16px)] whitespace-normal p-0 text-sm font-normal">
      {pill}
    </Tooltip>
  );
}

function Pill({ group, className }: { group: GroupBadge; className?: string }) {
  return (
    <span
      style={{ backgroundColor: group.color, color: groupInk(group.color, group.text_color) }}
      className={cn('whitespace-nowrap px-1 text-xs font-semibold uppercase leading-4 tracking-wider', className)}
    >
      {group.badge}
    </span>
  );
}

function GroupCard({ group, icon }: { group: GroupBadge; icon: number | null | undefined }) {
  const banner = groupImage(group.name, 'banner', group.banner);
  const members = group.name !== BOT_GROUP && typeof group.members === 'number' ? group.members : null;
  const title = groupTitle(group);
  const band = `light-dark(color-mix(in srgb, ${group.color} 14%, rgb(var(--background-secondary))), color-mix(in srgb, ${group.color} 20%, rgb(var(--background-secondary))))`;
  return (
    <span id="group-badge-card" data-group={group.name} className="relative flex flex-col">
      {banner ? (
        <img src={banner} alt="" loading="lazy" decoding="async" className="h-[104px] w-full border-b border-primaryStroke object-cover" />
      ) : (
        <span aria-hidden className="block h-[104px] w-full border-b border-primaryStroke" style={{ backgroundColor: group.color }} />
      )}
      <span className="flex flex-col px-[14px] pb-[22px]" style={{ backgroundColor: band }}>
        <span className="flex gap-3">
          <span className="relative -mt-10 h-20 w-20 shrink-0 overflow-hidden rounded-avatar border-4 border-solid" style={{ borderColor: band, backgroundColor: band }}>
            <GroupMark name={group.name} color={group.color} icon={icon} ink={group.text_color} className="h-full w-full text-3xl" />
          </span>
          <span className="flex h-10 min-w-0 flex-1 items-center gap-2">
            <Tooltip content={title}>
              <span id="group-badge-name" className="min-w-0 truncate text-lg font-[650] leading-[1.2] text-textPrimary">
                {title}
              </span>
            </Tooltip>
            {members !== null && (
              <span id="group-badge-members" className="ml-auto inline-flex shrink-0 items-center gap-1 whitespace-nowrap pl-1 text-[13px] tabular-nums text-textSecondary">
                <RiUserLine aria-hidden size={14} className="shrink-0" />
                {memberWords(members, compactCount(members))}
              </span>
            )}
          </span>
        </span>
        {group.about && <span className="mt-[14px] line-clamp-3 break-words text-sm leading-[1.4] text-textSecondary">{group.about}</span>}
      </span>
      {group.badge && (
        <span className="absolute right-2 top-2 flex overflow-hidden rounded-control border border-black/20">
          <Pill group={group} className="px-1.5 leading-5" />
        </span>
      )}
    </span>
  );
}
