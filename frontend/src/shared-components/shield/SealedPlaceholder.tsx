import { PLACEHOLDER, type SealedState } from '@/infra/shield/dm-logic';

export function SealedPlaceholder({ state }: { state: Exclude<SealedState, 'ok'> }) {
  return (
    <span data-lock={state} className="text-textTertiary">
      {PLACEHOLDER[state]}
    </span>
  );
}
