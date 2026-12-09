import type { GroupRoom, RolePerms } from './api.ts';

export interface ModPowers {
  kick: boolean;
  ban: boolean;
  voice: boolean;
  any: boolean;
}

export const NONE: ModPowers = { kick: false, ban: false, voice: false, any: false };

export function modPowers(room: GroupRoom | null, me: string | null | undefined, name: string): ModPowers {
  if (!room || !me || name === me) return NONE;
  const kick = room.perms.kick;
  const ban = room.perms.ban;
  const voice = kick || (room.perms as RolePerms & { voice?: boolean }).voice === true;
  if (room.roster?.some((m) => m.name === name && m.owner)) {
    if (!room.owner) return NONE;
    return { kick: false, ban: false, voice, any: voice };
  }
  return { kick, ban, voice, any: kick || ban || voice };
}

export function readsLog(room: GroupRoom | null): boolean {
  return !!room && (room.perms.kick || room.perms.ban);
}
