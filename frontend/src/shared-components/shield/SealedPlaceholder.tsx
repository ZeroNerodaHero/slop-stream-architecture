import { GROUP_NOKEY, PLACEHOLDER, type SealedState } from '@/infra/shield/dm-logic';

export function SealedPlaceholder({ state, group = false }: { state: Exclude<SealedState, 'ok'>; group?: boolean }) {
  return (
    <span data-lock={state} className="text-textTertiary">
      {group && state === 'nokey' ? GROUP_NOKEY : PLACEHOLDER[state]}
    </span>
  );
}
