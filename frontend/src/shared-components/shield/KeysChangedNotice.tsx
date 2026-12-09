import { RiLockLine } from '@remixicon/react';
import { lazy, Suspense, useState } from 'react';

import type { ShieldKey } from '@/infra/api';
import { seenKeysChanged, verifyPeer } from '@/infra/atoms/dm-atoms';
import { Button } from '@/shared-components/Button';

const SafetyCodeDialog = lazy(() => import('@/shared-components/shield/SafetyCodeDialog').then((m) => ({ default: m.SafetyCodeDialog })));

export function KeysChangedNotice({ name, them }: { name: string; them: ShieldKey | null }) {
  const [codeOpen, setCodeOpen] = useState(false);
  return (
    <div id="friend-chat-keys-changed" role="status" className="my-1 flex flex-wrap items-center gap-2 rounded-card border border-primaryStroke px-2.5 py-1.5 text-xs text-textSecondary">
      <RiLockLine aria-hidden size={12} className="shrink-0 text-caution" />
      <span className="min-w-0 flex-1">{name}&apos;s keys changed. compare safety codes</span>
      {them && (
        <Button id="friend-chat-keys-compare" size="sm" variant="outline" onClick={() => setCodeOpen(true)}>
          compare
        </Button>
      )}
      <Button id="friend-chat-keys-seen" size="sm" onClick={() => seenKeysChanged(name)}>
        ok
      </Button>
      {codeOpen && them && (
        <Suspense fallback={null}>
          <SafetyCodeDialog name={name} them={them} verified={false} onVerify={(sure) => void verifyPeer(name, sure)} onClose={() => setCodeOpen(false)} />
        </Suspense>
      )}
    </div>
  );
}
