import { useState } from 'react';

import type { GroupMember } from '@/infra/api';
import { findMembers } from '@/infra/member-list';
import { Button } from '@/shared-components/Button';
import { Face } from '@/shared-components/Face';
import { SearchInput } from '@/shared-components/SearchInput';
import { cn } from '@/utils/cn';

export const MAX_KEEPERS = 10;

export function KeeperPicker({ id, members, picked, onPick }: { id: string; members: GroupMember[]; picked: string[]; onPick: (next: string[]) => void }) {
  const [query, setQuery] = useState('');
  const shown = findMembers(members, query);
  const full = picked.length >= MAX_KEEPERS;
  return (
    <div id={id} className="flex flex-col gap-2 self-stretch text-left text-sm">
      <div className="flex items-center gap-2">
        <SearchInput
          id={`${id}-search`}
          label="search members"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onClear={() => setQuery('')}
          maxLength={32}
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          className="flex-1"
        />
        <span id={`${id}-count`} className="shrink-0 tabular-nums text-textTertiary">
          {picked.length}/{MAX_KEEPERS}
        </span>
      </div>
      <ul className="flex max-h-64 flex-col gap-1 overflow-y-auto overscroll-contain">
        {shown.map((member) => {
          const on = picked.includes(member.name);
          return (
            <li key={member.name} data-member={member.name} className="flex items-center gap-2 rounded-card border border-primaryStroke px-2 py-1">
              <Face name={member.name} version={member.avatar ?? null} className="h-7 w-7 shrink-0" />
              <span className="min-w-0 flex-1 truncate font-semibold">{member.name}</span>
              <Button
                size="sm"
                variant={on ? 'outline' : 'secondary'}
                aria-pressed={on}
                disabled={!on && full}
                className={cn(on && 'border-primaryBlue text-primaryBlue')}
                onClick={() => onPick(on ? picked.filter((n) => n !== member.name) : [...picked, member.name])}
              >
                {on ? 'keeper' : 'make keeper'}
              </Button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
