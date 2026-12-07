export type Scroller = { scrollTop: number };

export type Drill = { top: number; from: string };

export function drillIn(box: Scroller | null, from: string): Drill {
  const top = box?.scrollTop ?? 0;
  if (box) box.scrollTop = 0;
  return { top, from };
}

export function drillOut(box: Scroller | null, drill: Drill | null): string | null {
  if (!drill) return null;
  if (box) box.scrollTop = drill.top;
  return drill.from;
}
