export const STRAY_TAP = 600;
export const AFTER_DRAG = 400;

export function tapOpens(at: number, draggedAt: number, strayAt: number, scaled: boolean): boolean {
  if (scaled && at - strayAt < STRAY_TAP) return false;
  return at - draggedAt >= AFTER_DRAG;
}
