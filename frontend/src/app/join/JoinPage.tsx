import { useAtomValue } from 'jotai';
import { useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';

import { messageOf } from '@/infra/api';
import { meAtom, openAuthDialog } from '@/infra/atoms/auth-atoms';
import { reconnectChat } from '@/infra/atoms/chat-atoms';
import { groupPath } from '@/infra/group-slugs';
import { groupApi, type InvitePreview } from '@/infra/shield/group-api';
import { Button } from '@/shared-components/Button';
import { GroupMark } from '@/shared-components/GroupMark';
import { TextNotice } from '@/shared-components/NoticeDialog';
import { PageFrame } from '@/shared-components/PageFrame';

export function JoinPage() {
  const { code = '' } = useParams<{ code: string }>();
  const me = useAtomValue(meAtom);
  const navigate = useNavigate();
  const [got, setGot] = useState<{ code: string; preview: InvitePreview | null; error: string } | null>(null);
  const [joinError, setError] = useState('');
  const preview = got?.code === code ? got.preview : null;
  const error = got?.code === code ? got.error : '';
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);

  useEffect(() => {
    let live = true;
    groupApi
      .preview(code)
      .then((answer) => live && setGot({ code, preview: answer, error: '' }))
      .catch((err: unknown) => live && setGot({ code, preview: null, error: messageOf(err) }));
    return () => {
      live = false;
    };
  }, [code]);

  async function join() {
    if (!preview) return;
    setBusy(true);
    setError('');
    try {
      const answer = await groupApi.joinByCode(code);
      if (answer?.pending) {
        setSent(true);
        return;
      }
      reconnectChat();
      navigate(groupPath(preview.group));
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusy(false);
    }
  }

  const title = preview?.title || preview?.group || 'invite';
  return (
    <PageFrame title={title} titleId="join-title">
      {!preview && !error && <p className="text-textTertiary">loading…</p>}
      {error && (
        <p id="join-error" className="text-sm text-decrease">
          {error}
        </p>
      )}
      <TextNotice id="join-error-dialog" text={joinError} onClose={() => setError('')} />
      {preview && (
        <div id="join-preview" className="flex max-w-md items-center gap-4 rounded-card border border-primaryStroke p-4">
          <GroupMark name={preview.group} color="#5865f2" icon={preview.icon} className="h-14 w-14 shrink-0 rounded-control text-xl" />
          <div className="min-w-0 flex-1">
            <p className="truncate font-semibold">{title}</p>
            <p className="text-sm text-textTertiary">{preview.members === 1 ? '1 member' : `${preview.members} members`}</p>
          </div>
          {sent ? (
            <span id="join-sent" className="text-sm text-textSecondary">
              request sent
            </span>
          ) : me === null ? (
            <Button id="join-login" variant="primary" className="px-3 py-1.5 text-sm max-md:min-h-11" onClick={() => openAuthDialog('login')}>
              log in to join
            </Button>
          ) : (
            <Button id="join-go" variant="primary" className="px-3 py-1.5 text-sm max-md:min-h-11" disabled={busy || !me} onClick={() => void join()}>
              {preview.auto_approve ? 'join' : 'ask to join'}
            </Button>
          )}
        </div>
      )}
    </PageFrame>
  );
}
