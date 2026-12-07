export const NSFW_TIP = 'allow nsfw content in the server. nsfw content will make the server joinable by link and not publicly discoverable.';

export interface PrivacyRoom {
  public?: boolean;
  adult?: boolean;
  adult_locked?: boolean;
  owner?: boolean;
}

export function privacyToggle(room: PrivacyRoom): { isPublic: boolean; disabled: boolean } {
  const nsfw = room.adult === true;
  return { isPublic: !nsfw && room.public !== false, disabled: nsfw };
}

export function nsfwLock(room: PrivacyRoom): string | null {
  if (room.adult === true) return null;
  if (room.adult_locked) return 'a site admin turned adult content off here, so it stays off';
  return room.owner ? null : 'site admins can only turn adult content off';
}
