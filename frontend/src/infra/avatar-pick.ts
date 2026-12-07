export type AvatarChoice = 'yours' | 'generated';

export type AvatarPick = 'generated' | 'custom';

export interface AvatarInUse {
  avatar: number | null;
  custom_avatar: number | null;
  avatar_generated: boolean;
}

export type AvatarSave = { kind: 'none' } | { kind: 'upload'; picture: Blob } | { kind: 'use'; pick: AvatarPick };

export function firstChoice(version: number | null): AvatarChoice {
  return version === null ? 'generated' : 'yours';
}

export function avatarSaveOf(version: number | null, custom: number | null, choice: AvatarChoice, fresh: Blob | null): AvatarSave {
  if (choice === 'yours') {
    if (fresh) return { kind: 'upload', picture: fresh };
    return version === null && custom !== null ? { kind: 'use', pick: 'custom' } : { kind: 'none' };
  }
  return version === null ? { kind: 'none' } : { kind: 'use', pick: 'generated' };
}
