export type MemberOrder = 'name' | 'newest' | 'oldest';

export interface ListedMember {
  name: string;
  owner: boolean;
  joined?: number;
}

export function orderOf(order: string | undefined): MemberOrder {
  return order === 'newest' || order === 'oldest' ? order : 'name';
}

export function memberOrder(order: string | undefined): (a: ListedMember, b: ListedMember) => number {
  const by = orderOf(order);
  return (a, b) => {
    if (a.owner !== b.owner) return a.owner ? -1 : 1;
    if (by === 'newest') return (b.joined ?? 0) - (a.joined ?? 0) || a.name.localeCompare(b.name);
    if (by === 'oldest') return (a.joined ?? 0) - (b.joined ?? 0) || a.name.localeCompare(b.name);
    return a.name.localeCompare(b.name);
  };
}

export function sortMembers<T extends ListedMember>(list: readonly T[], order: string | undefined): T[] {
  return [...list].sort(memberOrder(order));
}

export function findMembers<T extends ListedMember>(list: readonly T[], query: string): T[] {
  const words = query.trim().toLocaleLowerCase();
  if (!words) return [...list];
  return list.filter((member) => member.name.toLocaleLowerCase().includes(words));
}
