import { useAtomValue } from 'jotai';
import { useState } from 'react';

import { chars } from '@/infra/atoms/chat-atoms';
import { canEditProfileAtom, profileWelcomeAtom, profileWelcomeDraftAtom, profileWelcomeStatusAtom, saveMyWelcome, whyNotEditAtom } from '@/infra/atoms/profile-atoms';
import { DEFAULT_WELCOME, MAX_WELCOME_CHARS } from '@/infra/atoms/welcome-atoms';
import { store } from '@/infra/store';
import { Button } from '@/shared-components/Button';
import { EquesLine } from '@/shared-components/ChatPanel';
import { INPUT } from '@/shared-components/input';
import { Tooltip } from '@/shared-components/Tooltip';
import { CHECKBOX, SECTION_TITLE, Status } from '@/shared-components/user-modal/parts';
import { cn } from '@/utils/cn';

export function WelcomeEditor({ id, previewClassName }: { id: string; previewClassName?: string }) {
  const welcome = useAtomValue(profileWelcomeAtom);
  const draft = useAtomValue(profileWelcomeDraftAtom);
  const status = useAtomValue(profileWelcomeStatusAtom);
  const canEdit = useAtomValue(canEditProfileAtom);
  const whyNot = useAtomValue(whyNotEditAtom);
  const left = MAX_WELCOME_CHARS - chars(draft.trim());
  const on = welcome?.on ?? true;
  const [at] = useState(() => Date.now());

  return (
    <>
      <div className="flex items-center justify-between gap-3">
        <label htmlFor={`${id}-on`} className="flex items-center gap-2 py-1.5 text-sm font-semibold text-textPrimary max-md:min-h-11">
          <input
            id={`${id}-on`}
            type="checkbox"
            checked={on}
            disabled={!canEdit}
            onChange={(e) => void saveMyWelcome(e.target.checked, welcome?.message ?? DEFAULT_WELCOME)}
            className={CHECKBOX}
          />
          eques welcome
        </label>
        <span id={`${id}-count`} className={cn('text-sm tabular-nums text-textTertiary', left < 20 && 'text-decrease')}>
          {left}
        </span>
      </div>
      <textarea
        id={id}
        value={draft}
        onChange={(e) => {
          store.set(profileWelcomeDraftAtom, e.target.value);
          if (store.get(profileWelcomeStatusAtom)) store.set(profileWelcomeStatusAtom, '');
        }}
        aria-label="welcome message"
        placeholder="welcome"
        rows={3}
        maxLength={MAX_WELCOME_CHARS}
        disabled={!canEdit || !on}
        aria-describedby={`${id}-count`}
        className={cn(INPUT, 'mt-2 block w-full resize-y py-1.5 leading-snug bubble:rounded-card')}
      />
      <div id={`${id}-preview`} className="relative mt-3 flex flex-col">
        <div className="flex items-center justify-between gap-3">
          <span className={SECTION_TITLE}>{on ? 'in your chat' : 'off: nobody sees it'}</span>
          {canEdit ? (
            <Button id={`${id}-save`} size="sm" variant="outline" disabled={!on} onClick={() => void saveMyWelcome(on, draft)}>
              save
            </Button>
          ) : (
            <Tooltip content={whyNot}>
              <span
                id={`${id}-why-not`}
                tabIndex={0}
                aria-label={`save: ${whyNot}`}
                className="flex shrink-0 rounded-control focus-visible:outline focus-visible:outline-2 focus-visible:outline-primaryBlue"
              >
                <Button id={`${id}-save`} size="sm" variant="outline" disabled className="pointer-events-none">
                  save
                </Button>
              </span>
            </Tooltip>
          )}
        </div>
        <Status id={`${id}-status`} text={status} quiet />
        <div
          role="group"
          aria-label="preview"
          className={cn(
            'mt-2 rounded-control border border-primaryStroke bg-background px-2 py-1.5 text-sm leading-snug bubble:rounded-card bubble:border-transparent',
            previewClassName,
            !on && 'opacity-50'
          )}
        >
          <EquesLine message={draft.trim() || DEFAULT_WELCOME} at={at} attrs={{ id: `${id}-line`, 'data-preview': true }} />
        </div>
      </div>
    </>
  );
}
