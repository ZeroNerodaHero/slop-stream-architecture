import { useAtomValue } from 'jotai';
import { type FormEvent, useEffect, useRef, useState } from 'react';

import { api, type ShieldLinkView } from '@/infra/api';
import { myIdAtom } from '@/infra/atoms/auth-atoms';
import { unlockWithLink } from '@/infra/atoms/shield-atoms';
import { type Bytes, b64u, sameBytes } from '@/infra/shield/codec';
import {
  type LinkEntry,
  linkCommit,
  linkKeys,
  type LinkKeys,
  linkSecret,
  linkShared,
  linkTranscript,
  openPayload,
  parseCode,
  parseLinkInput,
  type Via
} from '@/infra/shield/link';
import { goneOf, LINK_STOP_WORDS, type LinkStop, stopOf, watchLink } from '@/infra/shield/link-session';
import { ephemeral } from '@/infra/shield/primitives';
import { Button } from '@/shared-components/Button';
import { INPUT } from '@/shared-components/input';
import { LinkScanner } from '@/shared-components/shield/LinkScanner';
import { LinkSas } from '@/shared-components/shield/LinkSas';
import { Status } from '@/shared-components/user-modal/parts';
import { cn } from '@/utils/cn';

type Phase = 'scan' | 'type' | 'joining' | 'waiting' | 'confirm' | 'opening' | 'done' | 'stopped';
type Joined = { id: string; linkId: Bytes; via: Via; secret: Bytes; j: { sk: Bytes; pk: Bytes } };

interface LinkReceiverProps {
  entry: LinkEntry | null;
  onDone?: () => void;
}

export function LinkReceiver({ entry, onDone }: LinkReceiverProps) {
  const accountId = useAtomValue(myIdAtom);
  const [phase, setPhase] = useState<Phase>(entry ? 'joining' : 'scan');
  const [why, setWhy] = useState<LinkStop>('expired');
  const [keys, setKeys] = useState<LinkKeys | null>(null);
  const [typed, setTyped] = useState('');
  const [said, setSaid] = useState('');
  const joined = useRef<Joined | null>(null);
  const transcript = useRef<Bytes | null>(null);
  const keysRef = useRef<LinkKeys | null>(null);
  const opening = useRef(false);
  const started = useRef(false);
  const phaseRef = useRef<Phase>(phase);
  const [linkId, setLinkId] = useState<string | null>(null);

  useEffect(() => {
    phaseRef.current = phase;
  }, [phase]);

  const forget = () => {
    joined.current?.j.sk.fill(0);
    joined.current?.secret.fill(0);
    joined.current = null;
    transcript.current = null;
    keysRef.current?.key.fill(0);
    keysRef.current = null;
  };

  const stop = (stopWhy: LinkStop) => {
    forget();
    setLinkId(null);
    setKeys(null);
    setWhy(stopWhy);
    setPhase('stopped');
  };

  async function connect(to: LinkEntry) {
    opening.current = false;
    const j = ephemeral();
    try {
      const made = await api.joinShieldLink(
        to.via === 1 ? { link_id: b64u.encode(to.linkId), via: 1, epk: b64u.encode(j.pk) } : { handle: to.handle, via: 2, epk: b64u.encode(j.pk) }
      );
      const secret = to.via === 1 ? linkSecret(1, to.qs) : linkSecret(2, to.ts);
      joined.current = { id: made.link_id, linkId: b64u.decode(made.link_id), via: to.via, secret, j };
      setLinkId(made.link_id);
      setPhase('waiting');
    } catch (err) {
      j.sk.fill(0);
      stop(stopOf(err));
    }
  }

  const join = (to: LinkEntry) => {
    setPhase('joining');
    setSaid('');
    void connect(to);
  };

  useEffect(() => {
    if (!entry || started.current) return;
    started.current = true;
    void connect(entry);
  }, [entry]);

  const watching = phase === 'waiting' || phase === 'confirm' || phase === 'opening';

  async function receive(at: Joined, iv: string, ct: string) {
    const t = transcript.current;
    const key = keysRef.current?.key;
    if (!t || !key) return;
    setPhase('opening');
    let payload: Bytes | null = null;
    try {
      payload = await openPayload(key, b64u.decode(iv), b64u.decode(ct), t);
    } catch {
      await api.stopShieldLink(at.id, 'mismatch').catch(() => undefined);
      stop('mismatch');
      return;
    }
    try {
      const result = await unlockWithLink(payload);
      if (result !== 'ok') {
        await api.stopShieldLink(at.id, 'cancel').catch(() => undefined);
        stop(result === 'stale' ? 'stale' : 'bad');
        return;
      }
      await api.doneShieldLink(at.id).catch(() => undefined);
      forget();
      setPhase('done');
    } finally {
      payload.fill(0);
    }
  }

  useEffect(() => {
    if (!watching || !linkId) return;
    const onView = (view: ShieldLinkView) => {
      const at = joined.current;
      if (!at || at.id !== linkId || !accountId) return;
      if (view.state === 'gone') {
        if (phaseRef.current !== 'done') stop(goneOf(view));
        return;
      }
      if (!transcript.current && view.epk_c && view.commit) {
        const epkC = b64u.decode(view.epk_c);
        if (!sameBytes(linkCommit(at.linkId, epkC), b64u.decode(view.commit))) {
          void api.stopShieldLink(at.id, 'mismatch').catch(() => undefined);
          stop('mismatch');
          return;
        }
        const t = linkTranscript(accountId, at.linkId, at.via, epkC, at.j.pk);
        const shared = linkShared(at.j.sk, epkC);
        transcript.current = t;
        keysRef.current = linkKeys(shared, at.secret, t);
        setKeys(keysRef.current);
        shared.fill(0);
        setPhase('confirm');
      }
      if (view.state === 'sealed' && view.iv && view.ct && !opening.current) {
        opening.current = true;
        void receive(at, view.iv, view.ct);
      }
    };
    return watchLink(linkId, onView, () => stop('network'));
  }, [watching, linkId, accountId]);

  useEffect(
    () => () => {
      const at = joined.current;
      if (at && phaseRef.current !== 'done' && phaseRef.current !== 'stopped') void api.stopShieldLink(at.id, 'cancel').catch(() => undefined);
      joined.current?.j.sk.fill(0);
      joined.current = null;
    },
    []
  );

  function found(text: string) {
    const got = parseLinkInput(text, window.location.origin);
    if (got) void join(got);
    else {
      setSaid('not a link code');
      setPhase('type');
    }
  }

  async function paste() {
    try {
      found(await navigator.clipboard.readText());
    } catch {
      setSaid('nothing to paste');
      setPhase('type');
    }
  }

  function submitCode(e: FormEvent) {
    e.preventDefault();
    const code = parseCode(typed);
    if (!code) {
      setSaid('not a code');
      return;
    }
    void join({ via: 2, ...code });
  }

  async function cancel() {
    const at = joined.current;
    if (at) await api.stopShieldLink(at.id, 'cancel').catch(() => undefined);
    stop('cancel');
  }

  return (
    <div id="shield-receive" data-phase={phase} className="flex flex-col gap-3">
      {phase === 'scan' && <LinkScanner onFound={found} onType={() => setPhase('type')} onPaste={() => void paste()} />}
      {phase === 'type' && (
        <form className="flex flex-col gap-2" onSubmit={submitCode}>
          <label htmlFor="shield-receive-code" className="text-sm font-semibold text-textPrimary">
            code from your other screen
          </label>
          <div className="flex flex-wrap gap-1.5">
            <input
              id="shield-receive-code"
              value={typed}
              onChange={(e) => {
                setTyped(e.target.value);
                setSaid('');
              }}
              autoComplete="off"
              autoCapitalize="characters"
              spellCheck={false}
              placeholder="code"
              aria-describedby="shield-receive-code-hint shield-receive-status"
              aria-invalid={!!said}
              className={cn(INPUT, 'min-w-0 flex-1 basis-40 font-mono uppercase tracking-widest', said && 'border-decrease')}
            />
            <Button id="shield-receive-go" type="submit" size="sm" variant="primary" disabled={!typed.trim()}>
              link
            </Button>
          </div>
          <p id="shield-receive-code-hint" className="text-xs text-textTertiary">
            XXXXX-XXXXX
          </p>
          <div className="flex flex-wrap gap-1.5">
            <Button size="sm" onClick={() => void paste()}>
              paste
            </Button>
            {!entry && (
              <Button size="sm" onClick={() => setPhase('scan')}>
                scan instead
              </Button>
            )}
          </div>
          <Status id="shield-receive-status" text={said} />
        </form>
      )}
      {(phase === 'joining' || phase === 'waiting') && (
        <p id="shield-receive-wait" role="status" className="text-sm text-textSecondary">
          {phase === 'joining' ? 'connecting…' : 'waiting for your other screen'}
        </p>
      )}
      {(phase === 'confirm' || phase === 'opening') && keys && (
        <>
          <p className="text-sm font-semibold text-textPrimary">make sure this matches your other screen</p>
          <LinkSas id="shield-receive-sas" sas={keys.sas} />
          <p role="status" className="min-h-[1.5em] text-sm text-textSecondary">
            {phase === 'opening' ? 'unlocking…' : ''}
          </p>
        </>
      )}
      {(phase === 'waiting' || phase === 'confirm') && (
        <Button id="shield-receive-cancel" size="sm" className="self-start" onClick={() => void cancel()}>
          cancel
        </Button>
      )}
      {phase === 'done' && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p id="shield-receive-done" role="status" className="text-sm font-semibold text-increase">
            unlocked ✓
          </p>
          {onDone && (
            <Button size="sm" onClick={onDone}>
              done
            </Button>
          )}
        </div>
      )}
      {phase === 'stopped' && (
        <div className="flex flex-col gap-2">
          <p id="shield-receive-stopped" role="status" className="text-sm font-semibold text-textPrimary">
            {LINK_STOP_WORDS[why]}
          </p>
          {!entry && (
            <Button size="sm" className="self-start" onClick={() => setPhase('scan')}>
              try again
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
