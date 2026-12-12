import { RiKey2Line } from '@remixicon/react';
import { useAtomValue } from 'jotai';
import { useEffect, useState } from 'react';

import { authBusyAtom, loadPasskeySignIn, loginWithPasskey, passkeySignInAtom, preloadPasskeyLogin } from '@/infra/atoms/auth-atoms';
import { Button } from '@/shared-components/Button';
import { ConfirmDialog } from '@/shared-components/ConfirmDialog';
import { BUTTON } from '@/shared-components/user-modal/parts';
import { cn } from '@/utils/cn';

export function PasskeySignIn({ onDone }: { onDone: () => void }) {
  const on = useAtomValue(passkeySignInAtom);
  const busy = useAtomValue(authBusyAtom);
  const [failed, setFailed] = useState<string | null>(null);

  useEffect(() => {
    void loadPasskeySignIn();
  }, []);

  useEffect(() => {
    if (on) preloadPasskeyLogin();
  }, [on]);

  if (!on) return null;

  async function signIn() {
    const out = await loginWithPasskey();
    if (out.result === 'ok') onDone();
    else if (out.result === 'failed') setFailed(out.word);
  }

  return (
    <>
      <Button id="auth-passkey" type="button" variant="secondary" className={cn(BUTTON, 'w-full gap-2')} disabled={busy} onClick={() => void signIn()}>
        <RiKey2Line aria-hidden size={16} />
        sign in with passkey
      </Button>
      {failed !== null && (
        <ConfirmDialog
          id="auth-passkey-failed"
          title="passkey sign in failed"
          icon={<RiKey2Line aria-hidden size={20} />}
          closable
          alone
          message={failed}
          yes="ok"
          onYes={() => setFailed(null)}
          onNo={() => setFailed(null)}
        />
      )}
    </>
  );
}
