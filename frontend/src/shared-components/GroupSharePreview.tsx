import { RiUserLine } from '@remixicon/react';

import { groupInk } from '@/infra/group-ink';
import { memberWords, SHARE_CARD, shareUnit } from '@/shared-components/group-card';
import { GroupMark } from '@/shared-components/GroupMark';
import { cn } from '@/utils/cn';

const S = SHARE_CARD;

export function GroupSharePreview({
  id,
  slug,
  title,
  color,
  textColor,
  members,
  about,
  icon,
  iconSrc,
  banner,
  className
}: {
  id: string;
  slug: string;
  title: string;
  color: string;
  textColor: string | null;
  members: number;
  about: string;
  icon?: number | null;
  iconSrc?: string | null;
  banner: string | null;
  className?: string;
}) {
  const ink = groupInk(color, textColor);
  const words = about.trim();
  return (
    <span
      id={id}
      role="img"
      aria-label="share link preview"
      className={cn('relative block aspect-[1200/630] w-full overflow-hidden rounded-card border border-primaryStroke [container-type:inline-size]', className)}
      style={{ backgroundColor: color }}
    >
      <span className="absolute inset-x-0 top-0 block" style={{ height: shareUnit(S.banner), backgroundColor: color }}>
        {banner && <img src={banner} alt="" loading="lazy" decoding="async" className="block h-full w-full object-cover" />}
        <span aria-hidden className="absolute inset-x-0 bottom-0 block bg-black/[0.18]" style={{ height: shareUnit(S.seam) }} />
      </span>
      <span
        className="absolute block overflow-hidden rounded-avatar border-solid"
        style={{
          left: shareUnit(S.inset),
          top: shareUnit(S.iconTop),
          width: shareUnit(S.icon),
          height: shareUnit(S.icon),
          borderWidth: shareUnit(S.iconBorder),
          borderColor: color,
          backgroundColor: color
        }}
      >
        <GroupMark name={slug} color={color} icon={icon} src={iconSrc} ink={textColor} className="h-full w-full [font-size:8.6667cqw]" />
      </span>
      <span
        className="absolute flex items-center"
        style={{ left: shareUnit(S.textX), right: shareUnit(S.inset), top: shareUnit(S.rowTop), height: shareUnit(S.rowHeight), gap: shareUnit(S.rowGap), color: ink }}
      >
        <span data-share="name" className="min-w-0 flex-1 truncate font-bold leading-none tracking-[-0.01em]" style={{ fontSize: shareUnit(S.nameSize) }}>
          {title}
        </span>
        <span
          data-share="members"
          className="flex shrink-0 items-center whitespace-nowrap font-semibold leading-none"
          style={{ fontSize: shareUnit(S.membersSize), gap: shareUnit(S.personGap), opacity: S.metaOpacity }}
        >
          <RiUserLine aria-hidden style={{ width: shareUnit(S.person), height: shareUnit(S.person) }} className="shrink-0" />
          {memberWords(members)}
        </span>
      </span>
      {words && (
        <span
          data-share="about"
          className="absolute block truncate font-medium"
          style={{
            left: shareUnit(S.inset),
            right: shareUnit(S.inset),
            top: shareUnit(S.aboutTop),
            fontSize: shareUnit(S.aboutSize),
            lineHeight: S.aboutLine,
            color: ink,
            opacity: S.metaOpacity
          }}
        >
          {words}
        </span>
      )}
    </span>
  );
}
