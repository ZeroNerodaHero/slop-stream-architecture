export const COPIED_MS = 1200;

export function groupShareUrl(origin: string, slug: string): string {
  return `${origin.replace(/\/+$/, '')}/groups/${encodeURIComponent(slug)}`;
}
