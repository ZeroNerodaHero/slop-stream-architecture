import { RiKey2Line } from '@remixicon/react';
import { useAtomValue } from 'jotai';
import { useEffect, useState } from 'react';

import type { LoginPasskey } from '@/infra/api';
import { addLoginPasskey, type LoginAdd, removeLoginPasskey, shieldBusyAtom } from '@/infra/atoms/shield-atoms';
import { loadLoginPasskeys, loginPasskeysAtom, passkeyLoginOnAtom, shieldPasskeysAtom } from '@/infra/atoms/shield-state';
import { PASSKEY_WORDS } from '@/infra/shield/passkey';
import { Button } from '@/shared-components/Button';
import { ConfirmDialog } from '@/shared-components/ConfirmDialog';
import { PasskeyNotice } from '@/shared-components/shield/PasskeyNotice';
import { PasskeyUnsupported } from '@/shared-components/shield/PasskeyUnsupported';
import { Block } from '@/shared-components/user-modal/parts';

const day = (ms: number) => new Date(ms).toLocaleDateString();

const addWords = (result: LoginAdd): string => (result === 'ok' || result === 'login-only' || result === 'cancelled' ? '' : result === 'none' ? 'unlock again first' : PASSKEY_WORDS[result]);

export function LoginPasskeys() {
  const on = useAtomValue(passkeyLoginOnAtom);
  const passkeys = useAtomValue(loginPasskeysAtom);
  const busy = useAtomValue(shieldBusyAtom);
  const [said, setSaid] = useState('');
  const [nope, setNope] = useState(false);

  useEffect(() => {
    if (on) void loadLoginPasskeys();
  }, [on]);

  if (!on) return null;
  const list = passkeys ?? [];

  async function add() {
    const result = await addLoginPasskey({ any: true });
    if (result === 'unsupported' || result === 'address') setNope(true);
    else setSaid(addWords(result));
  }

  return (
    <Block id="sec-passkeys" title="passkeys" tip="sign in without a password">
      <div className="flex flex-col gap-1.5">
        {list.length === 0 && passkeys !== null && <p className="text-sm text-textTertiary">no passkeys yet</p>}
        {list.length > 0 && (
          <ul id="sec-passkey-list" className="flex flex-col gap-1.5">
            {list.map((p) => (
              <LoginPasskeyRow key={p.cred_hash} passkey={p} />
            ))}
          </ul>
        )}
        <div>
          <Button id="sec-passkey-add" size="sm" variant="outline" disabled={busy} onClick={() => void add()}>
            add a passkey
          </Button>
        </div>
      </div>
      {said && <PasskeyNotice id="sec-passkey-said" title="passkey not added" word={said} onClose={() => setSaid('')} />}
      {nope && <PasskeyUnsupported id="shield-passkey-unsupported" onClose={() => setNope(false)} />}
    </Block>
  );
}

function LoginPasskeyRow({ passkey }: { passkey: LoginPasskey }) {
  const busy = useAtomValue(shieldBusyAtom);
  const unlocks = !!useAtomValue(shieldPasskeysAtom)?.some((p) => p.cred_hash === passkey.cred_hash);
  const [removing, setRemoving] = useState(false);
  const id = passkey.cred_hash.slice(0, 8);

  return (
    <li data-login-passkey={id} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded-card border border-primaryStroke px-3 py-2">
      <span className="flex min-w-0 flex-col">
        <span className="truncate text-sm font-semibold text-textPrimary">{passkey.label}</span>
        <span className="text-xs text-textTertiary">
          added {day(passkey.created_at)} · {passkey.last_used_at ? `used ${day(passkey.last_used_at)}` : 'never used'}
        </span>
      </span>
      <Button size="sm" variant="outline-danger" onClick={() => setRemoving(true)}>
        remove
      </Button>
      {removing && (
        <ConfirmDialog
          id={`sec-passkey-remove-${id}`}
          title="remove passkey"
          icon={<RiKey2Line aria-hidden size={20} />}
          closable
          yes="remove"
          no="keep"
          stayOpen
          busy={busy}
          onYes={() => void removeLoginPasskey(passkey.cred_hash).then(() => setRemoving(false))}
          onNo={() => setRemoving(false)}
        >
          <p className="text-center text-sm text-textSecondary">{unlocks ? 'it also stops unlocking private messages' : 'also delete it in your password manager'}</p>
        </ConfirmDialog>
      )}
    </li>
  );
}
