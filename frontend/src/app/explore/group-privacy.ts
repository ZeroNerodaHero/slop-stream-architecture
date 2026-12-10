export const NSFW_TIP = 'nsfw servers are link-only, not listed';

export interface PrivacyRoom {
  public?: boolean;
  adult?: boolean;
  adult_locked?: boolean;
  owner?: boolean;
  shield?: unknown;
}

export function privacyToggle(room: PrivacyRoom): { isPublic: boolean; disabled: boolean } {
  const locked = room.adult === true || !!room.shield;
  return { isPublic: !locked && room.public !== false, disabled: locked };
}

export function nsfwLock(room: PrivacyRoom): string | null {
  if (room.adult === true) return null;
  if (room.adult_locked) return 'a site admin locked adult content off';
  return room.owner ? null : 'site admins can only turn adult content off';
}
