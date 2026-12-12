import { RiFingerprintLine } from '@remixicon/react';

import { cn } from '@/utils/cn';

const CORNER = 'absolute size-5 border-current';
const CORNERS = [
  'left-0 top-0 rounded-tl-[min(var(--r-control),10px)] border-l-[3px] border-t-[3px]',
  'right-0 top-0 rounded-tr-[min(var(--r-control),10px)] border-r-[3px] border-t-[3px]',
  'bottom-0 right-0 rounded-br-[min(var(--r-control),10px)] border-b-[3px] border-r-[3px]',
  'bottom-0 left-0 rounded-bl-[min(var(--r-control),10px)] border-b-[3px] border-l-[3px]'
];

export function FaceIdHero({ className }: { className?: string }) {
  return (
    <span aria-hidden className={cn('relative flex size-[72px] shrink-0 items-center justify-center text-primaryBlue', className)}>
      {CORNERS.map((corner) => (
        <span key={corner} className={cn(CORNER, corner)} />
      ))}
      <RiFingerprintLine size={40} />
    </span>
  );
}
