import { useEffect, useState } from 'react';

import { copyText } from '@/infra/copy-text';
import { groupApi, type GroupInvite } from '@/infra/shield/group-api';
import { Button } from '@/shared-components/Button';
import { Segmented, type SegmentedOption } from '@/shared-components/Segmented';

const DAY = 24 * 60 * 60;
type Expiry = '1' | '7' | '30';
const EXPIRIES: SegmentedOption<Expiry>[] = [
  { value: '1', label: '1 day' },
  { value: '7', label: '7 days' },
  { value: '30', label: '30 days' }
];
type Approve = 'ask' | 'auto';
const APPROVES: SegmentedOption<Approve>[] = [
  { value: 'ask', label: 'ask first' },
  { value: 'auto', label: 'let in' }
];

function inviteWords(invite: GroupInvite): string {
  const uses = invite.max_uses === null ? `${invite.uses} used` : `${invite.uses}/${invite.max_uses} used`;
  const until = invite.expires_at === null ? '' : ` · until ${new Date(invite.expires_at).toLocaleDateString()}`;
  return `${uses}${until}${invite.auto_approve ? ' · lets in' : ''}`;
}

export function InvitesSection({ server, run }: { server: string; run: (work: () => Promise<unknown>) => Promise<void> }) {
  const [invites, setInvites] = useState<GroupInvite[] | null>(null);
  const [expiry, setExpiry] = useState<Expiry>('7');
  const [approve, setApprove] = useState<Approve>('ask');
  const [copied, setCopied] = useState<string | null>(null);
  const [now] = useState(Date.now);

  useEffect(() => {
    let live = true;
    groupApi
      .invites(server)
      .then((got) => live && setInvites(got))
      .catch(() => live && setInvites([]));
    return () => {
      live = false;
    };
  }, [server]);

  const shown = (invites ?? []).filter((i) => !i.revoked && (i.expires_at === null || i.expires_at > now));

  return (
    <section id="manage-invites-section" className="flex flex-col gap-3">
      <div id="manage-invite-new" className="flex flex-wrap items-center gap-2">
        <Segmented id="invite-expiry" label="expires" options={EXPIRIES} value={expiry} onChange={setExpiry} className="h-8 shrink-0 max-md:h-10" />
        <Segmented id="invite-approve" label="joining" options={APPROVES} value={approve} onChange={setApprove} className="h-8 shrink-0 max-md:h-10" />
        <Button
          id="invite-create"
          size="sm"
          variant="outline"
          onClick={() =>
            void run(async () => {
              const made = await groupApi.invite(server, { expires_in_secs: Number(expiry) * DAY, auto_approve: approve === 'auto' });
              setInvites((now) => [made, ...(now ?? [])]);
            })
          }
        >
          new invite
        </Button>
      </div>
      {invites !== null && shown.length === 0 && <p className="text-textTertiary">no invites.</p>}
      <ul id="manage-invites" className="flex flex-col gap-2">
        {shown.map((invite) => (
          <li key={invite.code} data-invite={invite.code} className="flex flex-wrap items-center gap-2 rounded-card border border-primaryStroke px-2 py-1.5">
            <span className="min-w-0 flex-1">
              <span className="block truncate font-mono text-xs">{invite.url}</span>
              <span className="block text-xs text-textTertiary">{inviteWords(invite)}</span>
            </span>
            <Button
              id={`invite-copy-${invite.code}`}
              size="sm"
              onClick={() =>
                void copyText(new URL(invite.url, location.origin).href).then((ok) => {
                  setCopied(ok ? invite.code : null);
                })
              }
            >
              {copied === invite.code ? 'copied' : 'copy link'}
            </Button>
            <Button
              id={`invite-revoke-${invite.code}`}
              size="sm"
              variant="outline-danger"
              onClick={() =>
                void run(async () => {
                  await groupApi.revokeInvite(server, invite.code);
                  setInvites((now) => now?.filter((i) => i.code !== invite.code) ?? null);
                })
              }
            >
              revoke
            </Button>
          </li>
        ))}
      </ul>
    </section>
  );
}
