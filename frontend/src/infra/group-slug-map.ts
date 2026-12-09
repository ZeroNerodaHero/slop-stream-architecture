export interface SlugMap {
  slugs: Readonly<Record<string, string>>;
  keys: Readonly<Record<string, string>>;
}

export interface Slugged {
  name: string;
  slug?: string | null;
}

export const NO_SLUGS: SlugMap = { slugs: {}, keys: {} };

export function withSlugs(map: SlugMap, list: readonly Slugged[]): SlugMap {
  let slugs: Record<string, string> | null = null;
  let keys: Record<string, string> | null = null;
  for (const { name, slug } of list) {
    if (!slug || !name) continue;
    if ((slugs ?? map.slugs)[name] !== slug) {
      slugs ??= { ...map.slugs };
      slugs[name] = slug;
    }
    if (slug !== name && (keys ?? map.keys)[slug] !== name) {
      keys ??= { ...map.keys };
      keys[slug] = name;
    }
  }
  return slugs || keys ? { slugs: slugs ?? map.slugs, keys: keys ?? map.keys } : map;
}

export function keyIn(map: SlugMap, slug: string): string {
  return map.keys[slug] ?? slug;
}

export function slugIn(map: SlugMap, key: string): string {
  return map.slugs[key] ?? key;
}

export function pathIn(map: SlugMap, key: string, channel?: string | null): string {
  const base = `/groups/${encodeURIComponent(slugIn(map, key))}`;
  return channel ? `${base}/${encodeURIComponent(channel)}` : base;
}
