export type AvatarChoice = 'yours' | 'generated';

export type AvatarSave = { kind: 'none' } | { kind: 'upload'; picture: Blob } | { kind: 'remove' };

export function firstChoice(version: number | null): AvatarChoice {
  return version === null ? 'generated' : 'yours';
}

export function avatarSaveOf(version: number | null, choice: AvatarChoice, fresh: Blob | null): AvatarSave {
  if (choice === 'yours') return fresh ? { kind: 'upload', picture: fresh } : { kind: 'none' };
  return version === null ? { kind: 'none' } : { kind: 'remove' };
}
