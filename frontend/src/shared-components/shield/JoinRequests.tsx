import { useAtomValue } from 'jotai';
import { useEffect, useState } from 'react';

import { approveJoin, joinTickAtom } from '@/infra/atoms/shield-group-atoms';
import { groupApi, type JoinRequest } from '@/infra/shield/group-api';
import { Button } from '@/shared-components/Button';
import { Face } from '@/shared-components/Face';

export function JoinRequests({ server, run }: { server: string; run: (work: () => Promise<unknown>) => Promise<void> }) {
  const tick = useAtomValue(joinTickAtom);
  const [asks, setAsks] = useState<JoinRequest[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    groupApi
      .requests(server)
      .then((got) => live && setAsks(got))
      .catch(() => live && setAsks([]));
    return () => {
      live = false;
    };
  }, [server, tick]);

  const handle = (name: string, work: () => Promise<void>) => {
    setBusy(name);
    void run(async () => {
      try {
        await work();
        setAsks((now) => now?.filter((a) => a.name !== name) ?? null);
      } finally {
        setBusy(null);
      }
    });
  };

  if (asks === null) return null;
  return (
    <section id="manage-requests-section" className="flex flex-col gap-2">
      {asks.length === 0 && <p className="text-textTertiary">no requests.</p>}
      <ul id="manage-requests" className="flex flex-col gap-2">
        {asks.map((ask) => (
          <li key={ask.name} data-request={ask.name} className="flex items-start gap-2 rounded-card border border-primaryStroke px-2 py-1.5">
            <Face name={ask.name} version={ask.avatar} className="h-8 w-8 shrink-0" />
            <div className="min-w-0 flex-1">
              <span className="font-semibold">{ask.name}</span>
              {!ask.kid && <span className="ml-2 text-xs text-textTertiary">no keys yet</span>}
              {ask.note && <p className="whitespace-pre-wrap break-words text-textSecondary">{ask.note}</p>}
              <div className="mt-1 flex flex-wrap items-center gap-2">
                <Button
                  id={`request-approve-${ask.name}`}
                  size="sm"
                  variant="outline"
                  disabled={busy !== null}
                  onClick={() =>
                    handle(ask.name, async () => {
                      const failed = await approveJoin(server, ask.name, ask.kid);
                      if (failed) throw new Error(failed);
                    })
                  }
                >
                  approve
                </Button>
                <Button
                  id={`request-deny-${ask.name}`}
                  size="sm"
                  variant="outline-danger"
                  disabled={busy !== null}
                  onClick={() =>
                    handle(ask.name, async () => {
                      await groupApi.deny(server, ask.name);
                    })
                  }
                >
                  deny
                </Button>
              </div>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
