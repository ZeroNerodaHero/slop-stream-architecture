export const CARD_W = 340;
export const CARD_GAP = 8;
export const CARD_EDGE = 4;
export const CARD_PHONE_INSET = 8;

export interface Rect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface CardSpot {
  left: number;
  top: number;
}

export const CARD_SIDE_ATTR = 'data-card-beside';

export function groupTitle(group: { name: string; title?: string | null }): string {
  if (group.title && group.title.length > 0) return group.title;
  const bare = group.name.replace(/-\d+$/, '');
  return bare.length > 0 ? bare : group.name;
}

export function memberWords(count: number, shown: string = String(count)): string {
  return `${shown} ${count === 1 ? 'member' : 'members'}`;
}

export function cardWidth(vw: number): number {
  return Math.max(0, Math.min(CARD_W, vw - CARD_PHONE_INSET * 2));
}

export function placeCard({ badge, row = badge, panel, h, vw, vh }: { badge: Rect; row?: Rect; panel: Rect | null; h: number; vw: number; vh: number }): CardSpot {
  const w = cardWidth(vw);
  const midY = Math.max(CARD_EDGE, Math.min((badge.top + badge.bottom - h) / 2, vh - h - CARD_EDGE));
  const fits = (x: number) => x >= CARD_EDGE && x + w <= vw - CARD_EDGE;
  const left = Math.max(CARD_PHONE_INSET, Math.min(badge.left, vw - CARD_PHONE_INSET - w));
  const fitsY = (y: number) => y >= CARD_EDGE && y + h <= vh - CARD_EDGE;
  if (panel) {
    for (const x of [panel.left - CARD_GAP - w, panel.right + CARD_GAP]) if (fits(x)) return { left: x, top: midY };
    const spans = panel.left <= CARD_PHONE_INSET && panel.right >= vw - CARD_PHONE_INSET;
    if (!spans) for (const y of [panel.bottom + CARD_GAP, panel.top - CARD_GAP - h]) if (fitsY(y)) return { left, top: y };
  }
  for (const x of [badge.right + CARD_GAP, badge.left - CARD_GAP - w]) if (fits(x)) return { left: x, top: midY };
  const below = row.bottom + CARD_GAP;
  const above = row.top - CARD_GAP - h;
  const top = fitsY(below) || above < CARD_EDGE ? below : above;
  return { left, top: Math.max(CARD_EDGE, Math.min(top, vh - h - CARD_EDGE)) };
}

export const SHARE_CARD = {
  width: 1200,
  height: 630,
  banner: 340,
  seam: 3,
  inset: 56,
  icon: 260,
  iconTop: 210,
  iconBorder: 12,
  textX: 348,
  rowTop: 362,
  rowHeight: 96,
  rowGap: 28,
  nameSize: 80,
  membersSize: 40,
  person: 42,
  personGap: 10,
  aboutTop: 500,
  aboutSize: 42,
  aboutLine: 1.3,
  metaOpacity: 0.75
} as const;

export function shareUnit(px: number): string {
  return `${Number(((px / SHARE_CARD.width) * 100).toFixed(4))}cqw`;
}
