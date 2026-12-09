export const RENAME_DAYS = 180;
export const GROUP_NAME_CAP = 32;
const DAY_SECONDS = 86_400;

export function renameWait(renamedAt: number | null | undefined, nowMs: number): number {
  if (renamedAt === null || renamedAt === undefined) return 0;
  const left = renamedAt + RENAME_DAYS * DAY_SECONDS - nowMs / 1000;
  return left > 0 ? Math.ceil(left / DAY_SECONDS) : 0;
}

export function renameWords(days: number): string {
  return `rename in ${days}d`;
}
