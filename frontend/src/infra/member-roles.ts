import type { GroupRole, RolePerms } from './api.ts';

export interface HeldRole {
  id: string;
  name: string;
  color: string;
}

export interface RoleViewer {
  owner: boolean;
  admin?: boolean;
  perms: RolePerms;
  roles: GroupRole[];
}

export type Pending = Record<string, boolean>;

export interface RoleChip {
  role: HeldRole;
  removable: boolean;
}

export interface MemberRoles {
  chips: RoleChip[];
  offers: GroupRole[];
  edits: boolean;
}

export function reachesRole(viewer: RoleViewer, perms: RolePerms): boolean {
  if (viewer.owner || viewer.admin === true) return true;
  return (Object.keys(perms) as (keyof RolePerms)[]).every((key) => !perms[key] || viewer.perms[key] === true);
}

export function canTouchRoles(viewer: RoleViewer | null, targetOwner: boolean): boolean {
  return !!viewer && viewer.perms.roles && (!targetOwner || viewer.owner);
}

export function heldWith(held: HeldRole[], pending: Pending, roles: GroupRole[]): HeldRole[] {
  const out = held.filter((role) => pending[role.id] !== false);
  for (const [id, on] of Object.entries(pending)) {
    if (!on || out.some((role) => role.id === id)) continue;
    const role = roles.find((r) => r.id === id);
    if (role) out.push({ id: role.id, name: role.name, color: role.color });
  }
  return out;
}

export function settled(held: HeldRole[], pending: Pending): Pending {
  const out: Pending = {};
  for (const [id, on] of Object.entries(pending)) {
    if (held.some((role) => role.id === id) !== on) out[id] = on;
  }
  return out;
}

export function memberRoles(viewer: RoleViewer | null, held: HeldRole[], targetOwner: boolean, pending: Pending = {}): MemberRoles {
  const roles = viewer?.roles ?? [];
  const now = heldWith(held, pending, roles);
  const touch = canTouchRoles(viewer, targetOwner);
  const permsOf = (id: string) => roles.find((r) => r.id === id)?.perms;
  const chips = now.map((role) => {
    const perms = permsOf(role.id);
    return { role, removable: touch && !!viewer && !!perms && reachesRole(viewer, perms) };
  });
  const offers = touch && viewer ? roles.filter((role) => !now.some((h) => h.id === role.id) && reachesRole(viewer, role.perms)) : [];
  return { chips, offers, edits: touch && !!viewer && roles.some((role) => reachesRole(viewer, role.perms)) };
}
