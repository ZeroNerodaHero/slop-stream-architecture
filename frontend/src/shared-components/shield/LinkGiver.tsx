import { useAtomValue } from 'jotai';
import { useEffect, useMemo, useRef, useState } from 'react';

import { api, type ShieldLinkPeer, type ShieldLinkView } from '@/infra/api';
import { meAtom, myIdAtom } from '@/infra/atoms/auth-atoms';
import { type GiveSeed, seedFromCopy, seedFromPasskey, seedFromWords, shieldBusyAtom } from '@/infra/atoms/shield-atoms';
import { shieldPasskeysAtom, shieldPasskeysOnAtom } from '@/infra/atoms/shield-state';
import { type Bytes, b64u, random } from '@/infra/shield/codec';
import {
  formatCode,
  type LinkKeys,
  LINK_TTL_MS,
  linkCommit,
  linkKeys,
  linkPayload,
  linkSecret,
  linkShared,
  linkTranscript,
  qrUrl,
  randomCode,
  sealPayload,
  type Via
} from '@/infra/shield/link';
import { clock, goneOf, LINK_STOP_WORDS, type LinkStop, secondsLeft, stopOf, watchLink } from '@/infra/shield/link-session';
import { PASSKEY_WORDS } from '@/infra/shield/passkey';
import { ephemeral } from '@/infra/shield/primitives';
import { qrBytes, qrPath } from '@/infra/shield/qr';
import { Button } from '@/shared-components/Button';
import { LinkDialog } from '@/shared-components/shield/LinkDialog';
import { LinkSas } from '@/shared-components/shield/LinkSas';
import { PasskeyUnsupported } from '@/shared-components/shield/PasskeyUnsupported';
import { WordsUnlock } from '@/shared-components/shield/WordsUnlock';
import { CHECKBOX, Status } from '@/shared-components/user-modal/parts';

const HOLD_MS = 3000;

type Live = { id: string; linkId: Bytes; handle: string; ts: string; qs: Bytes; c: { sk: Bytes; pk: Bytes }; expiresMs: number };
type Joined = { via: Via; peer: ShieldLinkPeer; keys: LinkKeys; transcript: Bytes };
type Phase = 'idle' | 'making' | 'show' | 'confirm' | 'seed' | 'giving' | 'done' | 'stopped';

function QrCode({ text }: { text: string }) {
  const drawn = useMemo(() => {
    const { size, dark } = qrBytes(text);
    return { size, path: qrPath(size, dark) };
  }, [text]);
  return (
    <svg
      id="shield-link-qr"
      role="img"
      aria-label="qr code for your phone"
      viewBox={`-4 -4 ${drawn.size + 8} ${drawn.size + 8}`}
      shapeRendering="crispEdges"
      className="h-60 w-60 shrink-0 bg-white"
    >
      <rect x={-4} y={-4} width={drawn.size + 8} height={drawn.size + 8} fill="#ffffff" />
      <path d={drawn.path} fill="#000000" />
    </svg>
  );
}

const wipe = (live: Live | null) => {
  live?.c.sk.fill(0);
  live?.qs.fill(0);
};

export function LinkGiver() {
  const name = useAtomValue(meAtom) ?? '';
  const accountId = useAtomValue(myIdAtom);
  const busy = useAtomValue(shieldBusyAtom);
  const passkeysOn = useAtomValue(shieldPasskeysOnAtom);
  const passkeys = useAtomValue(shieldPasskeysAtom);
  const [phase, setPhase] = useState<Phase>('idle');
  const [why, setWhy] = useState<LinkStop>('expired');
  const [joined, setJoined] = useState<Joined | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [held, setHeld] = useState(false);
  const [ticked, setTicked] = useState(false);
  const [said, setSaid] = useState('');
  const [nope, setNope] = useState(false);
  const [link, setLinkState] = useState<Live | null>(null);
  const live = useRef<Live | null>(null);
  const revealing = useRef(false);
  const phaseRef = useRef<Phase>('idle');

  useEffect(() => {
    phaseRef.current = phase;
  }, [phase]);

  const setLink = (next: Live | null) => {
    live.current = next;
    setLinkState(next);
  };

  const stop = (stopWhy: LinkStop) => {
    wipe(live.current);
    setLink(null);
    setJoined(null);
    setWhy(stopWhy);
    setPhase('stopped');
  };

  const watching = phase === 'show' || phase === 'confirm' || phase === 'seed' || phase === 'giving';
  const linkId = link?.id ?? null;

  useEffect(() => {
    if (!watching || !linkId) return;
    const onView = (view: ShieldLinkView) => {
      const at = live.current;
      if (!at || at.id !== linkId) return;
      if (view.state === 'done') {
        wipe(at);
        setLink(null);
        setPhase('done');
        return;
      }
      if (view.state === 'gone') {
        stop(goneOf(view));
        return;
      }
      if ((view.state === 'joined' || view.state === 'revealed') && view.epk_j && (view.via === 1 || view.via === 2) && !revealing.current) {
        revealing.current = true;
        const via = view.via;
        const epkJ = b64u.decode(view.epk_j);
        const peer = view.peer ?? {};
        void (async () => {
          try {
            if (view.state === 'joined') await api.revealShieldLink(at.id, b64u.encode(at.c.pk));
            if (!accountId) throw new Error('not logged in');
            const transcript = linkTranscript(accountId, at.linkId, via, at.c.pk, epkJ);
            const shared = linkShared(at.c.sk, epkJ);
            const keys = linkKeys(shared, linkSecret(via, via === 1 ? at.qs : at.ts), transcript);
            shared.fill(0);
            setJoined({ via, peer, keys, transcript });
            setHeld(false);
            setTicked(false);
            setPhase('confirm');
          } catch (err) {
            stop(stopOf(err));
          }
        })();
      }
    };
    return watchLink(linkId, onView, () => stop('network'));
  }, [watching, linkId, accountId]);

  useEffect(() => {
    if (!watching) return;
    const timer = setInterval(() => {
      const t = Date.now();
      setNow(t);
      const at = live.current;
      if (at && t >= at.expiresMs && phaseRef.current !== 'giving') stop('expired');
    }, 1000);
    return () => clearInterval(timer);
  }, [watching]);

  useEffect(() => {
    if (phase !== 'confirm') return;
    const timer = setTimeout(() => setHeld(true), HOLD_MS);
    return () => clearTimeout(timer);
  }, [phase]);

  useEffect(
    () => () => {
      const at = live.current;
      if (at && phaseRef.current !== 'done') void api.stopShieldLink(at.id, 'cancel').catch(() => undefined);
      wipe(at);
      live.current = null;
    },
    []
  );

  async function start() {
    setPhase('making');
    setSaid('');
    revealing.current = false;
    const c = ephemeral();
    const qs = random(16);
    const ts = randomCode();
    try {
      const made = await api.makeShieldLink();
      const linkId = b64u.decode(made.link_id);
      await api.commitShieldLink(made.link_id, b64u.encode(linkCommit(linkId, c.pk)));
      setLink({ id: made.link_id, linkId, handle: made.handle, ts, qs, c, expiresMs: Date.now() + LINK_TTL_MS - 1000 });
      setNow(Date.now());
      setPhase('show');
    } catch (err) {
      c.sk.fill(0);
      qs.fill(0);
      setWhy(stopOf(err));
      setPhase('stopped');
    }
  }

  async function seal(given: GiveSeed) {
    const at = live.current;
    if (!at || !joined) {
      given.seed.fill(0);
      return;
    }
    setPhase('giving');
    const payload = linkPayload(given.seed, given.kid, given.createdMs);
    given.seed.fill(0);
    try {
      const { iv, ct } = await sealPayload(joined.keys.key, payload, joined.transcript);
      await api.sealShieldLink(at.id, b64u.encode(iv), b64u.encode(ct));
    } catch (err) {
      stop(stopOf(err));
    } finally {
      payload.fill(0);
      joined.keys.key.fill(0);
    }
  }

  async function give() {
    const given = await seedFromCopy();
    if (given) await seal(given);
    else setPhase('seed');
  }

  async function fromPasskey() {
    setSaid('');
    const got = await seedFromPasskey();
    if (got === 'unsupported') setNope(true);
    else if (typeof got === 'string') setSaid(PASSKEY_WORDS[got]);
    else await seal(got);
  }

  async function fromWords(phrase: string): Promise<string> {
    const got = await seedFromWords(phrase);
    if (got === 'bad') return 'not 12 valid words';
    if (got === 'stale') return 'wrong words for this account';
    await seal(got);
    return '';
  }

  async function mismatch() {
    const at = live.current;
    if (at) await api.stopShieldLink(at.id, 'mismatch').catch(() => undefined);
    stop('mismatch');
  }

  async function cancel() {
    const at = live.current;
    if (at) await api.stopShieldLink(at.id, 'cancel').catch(() => undefined);
    wipe(at);
    setLink(null);
    setJoined(null);
    setPhase('idle');
  }

  const at = link;
  const left = at ? secondsLeft(at.expiresMs, now) : 0;
  const ago = joined?.peer.at ? Math.max(0, Math.round((now - joined.peer.at) / 1000)) : null;
  const canGive = held && (joined?.via !== 2 || ticked) && !busy;
  const sure = (phase === 'confirm' || phase === 'seed' || phase === 'giving') && joined;

  const dismiss = () => {
    if (phase === 'done' || phase === 'stopped') setPhase('idle');
    else void cancel();
  };

  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 py-1.5">
      <span className="text-sm font-semibold text-textPrimary">phones</span>
      <Button id="shield-link-start" size="sm" variant="outline" disabled={phase !== 'idle'} onClick={() => void start()}>
        link a phone
      </Button>
      {phase !== 'idle' && phase !== 'making' && (
        <LinkDialog id="shield-link-dialog" title={sure ? `link a phone to @${name}` : 'link a phone'} busy={phase === 'giving'} onClose={dismiss}>
          <div id="shield-link" data-phase={phase} className="flex flex-col items-center gap-3 self-stretch">
            {phase === 'show' && at && (
              <>
                <p className="text-sm font-semibold text-textPrimary">scan with your phone</p>
                <div className="flex flex-col items-center gap-3">
                  <QrCode text={qrUrl(window.location.origin, at.linkId, at.qs)} />
                  <div className="flex flex-col items-center gap-1">
                    <span className="text-xs text-textTertiary">or type this code</span>
                    <span id="shield-link-code" className="select-all font-mono text-xl font-semibold tracking-widest">
                      {formatCode(at.handle, at.ts)}
                    </span>
                    <span id="shield-link-clock" aria-label="time left" className="font-mono text-sm text-textSecondary">
                      {clock(left)}
                    </span>
                  </div>
                </div>
                <div className="flex justify-end self-stretch">
                  <Button id="shield-link-cancel" size="sm" onClick={() => void cancel()}>
                    cancel
                  </Button>
                </div>
              </>
            )}
            {sure && (
              <>
                <p className="text-sm text-textSecondary">check your phone shows the same</p>
                <LinkSas id="shield-link-sas" sas={joined.keys.sas} />
                <div id="shield-link-peer" className="flex flex-col items-center gap-0.5 text-sm">
                  <span className="font-semibold text-textPrimary">
                    {joined.peer.device ?? 'unknown device'} · {joined.peer.place ?? 'unknown place'}
                  </span>
                  {ago !== null && <span className="text-xs text-textTertiary">requested {ago}s ago</span>}
                  {joined.peer.abroad && (
                    <span id="shield-link-abroad" className="text-sm font-semibold text-caution">
                      this phone looks like it&apos;s in another country
                    </span>
                  )}
                </div>
                <div className="flex flex-col items-center gap-0.5 text-sm text-textSecondary">
                  <span>
                    this phone reads <strong className="text-textPrimary">all</strong> your private messages
                  </span>
                  <span>only continue if you hold it</span>
                  <span>nodentity will never ask you this</span>
                </div>
                {phase === 'confirm' && (
                  <>
                    {joined.via === 2 && (
                      <label htmlFor="shield-link-match" className="relative flex items-center gap-2 text-sm font-semibold text-textPrimary">
                        <input id="shield-link-match" type="checkbox" checked={ticked} onChange={(e) => setTicked(e.target.checked)} className={CHECKBOX} />
                        the codes match
                      </label>
                    )}
                    <div className="flex flex-wrap justify-center gap-1.5">
                      <Button id="shield-link-give" variant="primary" className="max-md:min-h-12" disabled={!canGive} onClick={() => void give()}>
                        codes match, give keys
                      </Button>
                      <Button id="shield-link-mismatch" size="sm" variant="outline-danger" onClick={() => void mismatch()}>
                        they don&apos;t match
                      </Button>
                    </div>
                  </>
                )}
                {phase === 'seed' && (
                  <div className="relative flex flex-col gap-2 self-stretch [&>form]:text-left">
                    <p className="text-sm font-semibold text-textPrimary">unlock to give keys</p>
                    {nope && <PasskeyUnsupported id="shield-passkey-unsupported" onClose={() => setNope(false)} />}
                    {passkeysOn && (passkeys?.length ?? 0) > 0 && (
                      <Button id="shield-link-passkey" size="sm" variant="primary" className="self-center" disabled={busy} onClick={() => void fromPasskey()}>
                        use passkey
                      </Button>
                    )}
                    <WordsUnlock idPrefix="shield-link" action="give keys" onWords={fromWords} />
                    <Status id="shield-link-status" text={said} quiet />
                  </div>
                )}
                {phase === 'giving' && (
                  <p id="shield-link-giving" role="status" className="text-sm text-textSecondary">
                    giving keys…
                  </p>
                )}
              </>
            )}
            {phase === 'done' && (
              <div className="flex flex-col items-center gap-3">
                <p id="shield-link-done" role="status" className="text-sm font-semibold text-increase">
                  phone linked ✓
                </p>
                <Button size="sm" onClick={() => setPhase('idle')}>
                  done
                </Button>
              </div>
            )}
            {phase === 'stopped' && (
              <div className="flex flex-col items-center gap-3">
                <p id="shield-link-stopped" role="status" className="text-sm font-semibold text-textPrimary">
                  {LINK_STOP_WORDS[why]}
                </p>
                <span className="flex gap-1.5">
                  <Button id="shield-link-again" size="sm" variant="outline" onClick={() => void start()}>
                    try again
                  </Button>
                  <Button size="sm" onClick={() => setPhase('idle')}>
                    close
                  </Button>
                </span>
              </div>
            )}
          </div>
        </LinkDialog>
      )}
    </div>
  );
}
