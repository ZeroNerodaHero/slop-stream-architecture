import { useLayoutEffect, useRef, useState } from 'react';

import { groupInk } from '@/infra/group-ink';
import { memberWords } from '@/shared-components/group-card';
import { cn } from '@/utils/cn';

const W = 1200;
const H = 630;
const PAD = 64;
const RIGHT = W - PAD;
const ICON = 208;
const LOGO = 57;
const LOGO_GAP = 5;
const ADDRESS_Y = 88;
const ADDRESS_SIZE = 33;
const ROW_MIDDLE = ADDRESS_Y - ADDRESS_SIZE * 0.36;
const GREENTEXT = '>inb4 dis ip-grabber';
const GREENTEXT_SIZE = 29;
const BUTTON_H = 76;
const BUTTON_SIZE = 34;
const DOMAIN = 'nodentity.xyz';

function widthOf(text: string, size: number): number {
  return text.length * size * 0.56;
}

function fitSize(text: string, room: number, max: number, min: number): number {
  return Math.max(min, Math.min(max, room / Math.max(1, text.length * 0.56)));
}

export function GroupSharePreview({
  id,
  slug,
  title,
  color,
  textColor,
  members,
  icon,
  banner,
  className
}: {
  id: string;
  slug: string;
  title: string;
  color: string;
  textColor: string | null;
  members: number;
  icon: string | null;
  banner: string | null;
  className?: string;
}) {
  const address = `${DOMAIN}/groups/${slug}`;
  const addressRef = useRef<SVGTextElement | null>(null);
  const [measured, setMeasured] = useState<{ text: string; width: number } | null>(null);
  const tx = PAD + ICON + 40;
  const nameSize = fitSize(title, RIGHT - tx, 96, 52);
  const addressRoom = RIGHT - (PAD + 14 + widthOf(GREENTEXT, GREENTEXT_SIZE) + 6 + 32) - (LOGO + LOGO_GAP + 3);
  const addressSize = fitSize(address, addressRoom, ADDRESS_SIZE, 20);
  const addressWidth = measured?.text === `${address}:${addressSize}` ? measured.width : widthOf(address, addressSize);
  const lx = RIGHT - addressWidth - LOGO_GAP - LOGO;
  const words = textColor ?? '#ffffff';
  const ink = groupInk(color, textColor);
  const bw = widthOf('join now', BUTTON_SIZE) + 80;
  const bx = RIGHT - bw;
  const by = H - PAD - BUTTON_H;
  const iy = H - PAD - ICON;
  const r = ICON / 2;
  const cx = PAD + r;
  const cy = iy + r;

  useLayoutEffect(() => {
    const text = addressRef.current;
    if (!text || typeof text.getComputedTextLength !== 'function') return;
    const key = `${address}:${addressSize}`;
    const width = text.getComputedTextLength();
    if (width > 0) setMeasured((was) => (was?.text === key && was.width === width ? was : { text: key, width }));
  }, [address, addressSize]);

  return (
    <svg
      id={id}
      role="img"
      aria-label="share link preview"
      viewBox={`0 0 ${W} ${H}`}
      className={cn('block aspect-[1200/630] w-full overflow-hidden rounded-card border border-primaryStroke', className)}
    >
      <defs>
        <linearGradient id={`${id}-top`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#000" stopOpacity="0.45" />
          <stop offset="1" stopColor="#000" stopOpacity="0" />
        </linearGradient>
        <linearGradient id={`${id}-fade`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#000" stopOpacity="0" />
          <stop offset="1" stopColor="#000" stopOpacity="0.88" />
        </linearGradient>
        <clipPath id={`${id}-round`}>
          <circle cx={cx} cy={cy} r={r} />
        </clipPath>
        <filter id={`${id}-halo`} x="-25%" y="-25%" width="150%" height="150%">
          <feMorphology in="SourceAlpha" operator="dilate" radius="3" result="grown" />
          <feFlood floodColor="#ffffff" />
          <feComposite in2="grown" operator="in" result="ring" />
          <feMerge>
            <feMergeNode in="ring" />
            <feMergeNode in="SourceGraphic" />
          </feMerge>
        </filter>
      </defs>
      <rect width={W} height={H} fill="#14141a" />
      <rect width={W} height={H} fill={color} fillOpacity="0.62" />
      {banner && (
        <>
          <image href={banner} width={W} height={H} preserveAspectRatio="xMidYMid slice" />
          <rect width={W} height={H} fill={color} fillOpacity="0.3" />
        </>
      )}
      <rect width={W} height="170" fill={`url(#${id}-top)`} />
      <rect y="200" width={W} height="430" fill={`url(#${id}-fade)`} />
      {icon ? (
        <image href={icon} x={PAD} y={iy} width={ICON} height={ICON} preserveAspectRatio="xMidYMid slice" clipPath={`url(#${id}-round)`} />
      ) : (
        <>
          <circle cx={cx} cy={cy} r={r} fill={color} />
          <text x={cx} y={cy + 36} textAnchor="middle" fontFamily="Geist Variable, Geist, sans-serif" fontWeight="700" fontSize="104" fill={ink}>
            {(title.slice(0, 1) || '?').toUpperCase()}
          </text>
        </>
      )}
      <circle cx={cx} cy={cy} r={r - 2.5} fill="none" stroke="#ffffff" strokeOpacity="0.92" strokeWidth="5" />
      <text data-share="name" x={tx} y={cy + 8} fontFamily="Geist Variable, Geist, sans-serif" fontWeight="700" fontSize={nameSize} fill={words}>
        {title}
      </text>
      <text data-share="members" x={tx} y={cy + 62} fontFamily="Geist Variable, Geist, sans-serif" fontWeight="700" fontSize="36" fill={words} fillOpacity="0.72">
        {memberWords(members)}
      </text>
      <rect x={bx} y={by} width={bw} height={BUTTON_H} rx={BUTTON_H / 2} fill={color} />
      <text
        data-share="join"
        x={bx + bw / 2}
        y={by + BUTTON_H / 2 + BUTTON_SIZE * 0.36}
        textAnchor="middle"
        fontFamily="Geist Variable, Geist, sans-serif"
        fontWeight="700"
        fontSize={BUTTON_SIZE}
        fill={ink}
      >
        join now
      </text>
      <image href="/icon-192.png" x={lx} y={ROW_MIDDLE - LOGO / 2} width={LOGO} height={LOGO} filter={`url(#${id}-halo)`} />
      <text
        x={PAD + 14}
        y={ROW_MIDDLE + GREENTEXT_SIZE * 0.31}
        fontFamily="Geist Mono Variable, Geist Mono, monospace"
        fontWeight="600"
        fontSize={GREENTEXT_SIZE}
        fill="#789922"
        stroke="#ffffff"
        strokeWidth="12"
        strokeLinejoin="round"
        paintOrder="stroke"
      >
        {GREENTEXT}
      </text>
      <text
        ref={addressRef}
        data-share="address"
        x={RIGHT}
        y={ADDRESS_Y}
        textAnchor="end"
        fontFamily="Geist Variable, Geist, sans-serif"
        fontWeight="700"
        fontSize={addressSize}
        fill={words}
        fillOpacity="0.72"
      >
        {address}
      </text>
    </svg>
  );
}
