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
  width: number | null;
}

export function groupTitle(group: { name: string; title?: string | null }): string {
  if (group.title && group.title.length > 0) return group.title;
  const bare = group.name.replace(/-\d+$/, '');
  return bare.length > 0 ? bare : group.name;
}

export function memberWords(count: number, shown: string = String(count)): string {
  return `${shown} ${count === 1 ? 'member' : 'members'}`;
}

export function placeCard({ badge, row = badge, panel, w = CARD_W, h, vw, vh }: { badge: Rect; row?: Rect; panel: Rect | null; w?: number; h: number; vw: number; vh: number }): CardSpot {
  const midY = Math.max(CARD_EDGE, Math.min((badge.top + badge.bottom - h) / 2, vh - h - CARD_EDGE));
  const fits = (x: number) => x >= CARD_EDGE && x + w <= vw - CARD_EDGE;
  const around = panel ?? badge;
  const sides = panel ? [around.left - CARD_GAP - w, around.right + CARD_GAP] : [around.right + CARD_GAP, around.left - CARD_GAP - w];
  for (const x of sides) if (fits(x)) return { left: x, top: midY, width: null };
  const width = Math.max(0, vw - CARD_PHONE_INSET * 2);
  const below = row.bottom + CARD_GAP;
  const above = row.top - CARD_GAP - h;
  const top = below + h <= vh - CARD_EDGE || above < CARD_EDGE ? below : above;
  return { left: CARD_PHONE_INSET, top: Math.max(CARD_EDGE, Math.min(top, vh - h - CARD_EDGE)), width };
}
