import { useAtomValue } from 'jotai';
import { useState } from 'react';

import { type GroupRoom, messageOf } from '@/infra/api';
import { makePrivate, shieldGroupsOnAtom } from '@/infra/atoms/shield-group-atoms';
import { groupApi } from '@/infra/shield/group-api';
import { Button } from '@/shared-components/Button';
import { ConfirmDialog } from '@/shared-components/ConfirmDialog';
import { KeeperPicker } from '@/shared-components/shield/KeeperPicker';

type Step = 'ask' | 'keepers' | null;

export function GroupShieldSection({ server, room }: { server: string; room: GroupRoom }) {
  const on = useAtomValue(shieldGroupsOnAtom);
  const [step, setStep] = useState<Step>(null);
  const [picked, setPicked] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const shield = room.shield;
  if (!room.owner || (!shield && !on)) return null;

  const close = () => {
    setStep(null);
    setError('');
  };

  const flip = async () => {
    setBusy(true);
    setError('');
    const failed = await makePrivate(server, picked);
    setBusy(false);
    if (failed) setError(failed);
    else close();
  };

  const saveKeepers = async () => {
    setBusy(true);
    setError('');
    try {
      await groupApi.keepers(server, picked);
      close();
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div id="group-shield" className="flex flex-col gap-2">
      <div className="flex min-h-[34px] items-center justify-between gap-4 max-md:min-h-10">
        <span className="text-sm font-semibold text-textPrimary">{shield ? 'keepers' : 'end-to-end encryption'}</span>
        {shield ? (
          <Button
            id="group-keepers-edit"
            size="sm"
            onClick={() => {
              setPicked(shield.keepers);
              setStep('keepers');
            }}
          >
            change keepers
          </Button>
        ) : (
          <Button
            id="group-make-private"
            size="sm"
            variant="outline"
            onClick={() => {
              setPicked([]);
              setStep('ask');
            }}
          >
            make private
          </Button>
        )}
      </div>
      {shield && shield.keepers.length > 0 && (
        <p id="group-keepers" className="text-xs text-textTertiary">
          {shield.keepers.join(', ')}
        </p>
      )}
      {step === 'ask' && (
        <ConfirmDialog id="group-shield-confirm" title="make this group private?" message="it can't go public again." yes="next" no="cancel" onYes={() => setStep('keepers')} onNo={close} />
      )}
      {step === 'keepers' && (
        <ConfirmDialog
          id="group-shield-keepers"
          title="pick keepers"
          yes={shield ? 'save' : 'make private'}
          no="cancel"
          stayOpen
          busy={busy}
          error={error}
          onYes={() => void (shield ? saveKeepers() : flip())}
          onNo={close}
        >
          <KeeperPicker id="group-keeper-picker" members={(room.roster ?? []).filter((m) => !m.owner)} picked={picked} onPick={setPicked} />
        </ConfirmDialog>
      )}
    </div>
  );
}
