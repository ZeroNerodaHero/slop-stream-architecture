import { RiGlobalLine, RiLockLine } from '@remixicon/react';

import { LabeledSwitch } from '@/shared-components/LabeledSwitch';

interface VisibilityToggleProps {
  isPublic: boolean;
  onChange: (isPublic: boolean) => void;
  ids: [string, string];
  className?: string;
  disabled?: boolean;
}

const PRIVATE = { text: 'private', Icon: RiLockLine };
const PUBLIC = { text: 'public', Icon: RiGlobalLine };

export function VisibilityToggle({ isPublic, onChange, ids, className, disabled }: VisibilityToggleProps) {
  return (
    <LabeledSwitch
      id={ids[1]}
      checked={!isPublic}
      onChange={(isPrivate) => onChange(!isPrivate)}
      label="private"
      on={PRIVATE}
      off={PUBLIC}
      className={className}
      disabled={disabled}
    />
  );
}
