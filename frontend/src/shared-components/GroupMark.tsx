import { useAtomValue } from 'jotai';

import { groupImage } from '@/infra/api';
import { groupInksAtom } from '@/infra/atoms/groups-atoms';
import { cleanInk } from '@/infra/group-ink';
import { cn } from '@/utils/cn';

export function GroupMark({
  id,
  name,
  color,
  icon,
  src,
  ink,
  className
}: {
  id?: string;
  name: string;
  color: string;
  icon?: number | null;
  src?: string | null;
  ink?: string | null;
  className?: string;
}) {
  const heard = useAtomValue(groupInksAtom).get(name);
  const url = src ?? groupImage(name, 'icon', icon);
  if (url) return <img id={id} src={url} alt="" loading="lazy" decoding="async" className={cn('shrink-0 object-cover', className)} />;
  const text = cleanInk(ink === undefined ? heard : ink);
  return (
    <span id={id} className={cn('flex shrink-0 items-center justify-center font-semibold uppercase text-white', className)} style={{ backgroundColor: color, color: text ?? undefined }}>
      {name.slice(0, 1)}
    </span>
  );
}
