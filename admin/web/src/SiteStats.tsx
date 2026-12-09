import { useEffect, useState } from 'react';

import { getSite, type SiteStats as Stats } from './api';
import { HereDot, Tooltip } from './ui';

const EVERY_MS = 20_000;

function Stat({ n, word, tip }: { n: number | null; word: string; tip: string }) {
  return (
    <Tooltip content={n == null ? `${word} not reachable` : tip}>
      <span tabIndex={0} className="site-stat whitespace-nowrap">
        <b className="font-semibold tabular-nums text-textPrimary">{n ?? '–'}</b> {word}
      </span>
    </Tooltip>
  );
}

export function SiteStats() {
  const [s, setS] = useState<Stats | null>(null);

  useEffect(() => {
    let live = true;
    const load = () => {
      if (document.hidden) return;
      getSite()
        .then((v) => live && setS(v))
        .catch(() => {});
    };
    load();
    const t = window.setInterval(load, EVERY_MS);
    document.addEventListener('visibilitychange', load);
    return () => {
      live = false;
      window.clearInterval(t);
      document.removeEventListener('visibilitychange', load);
    };
  }, []);

  if (!s) return null;
  const sep = <span aria-hidden className="text-textTertiary">·</span>;
  return (
    <p id="site-stats" className="flex h-8 min-w-0 items-center gap-2 overflow-hidden rounded-control max-md:order-last max-md:w-full border border-primaryStroke bg-backgroundSecondary px-2.5 text-xs text-textSecondary">
      <HereDot label="signed in, on the site now" />
      <Stat n={s.online} word="online" tip="signed-in people on the site now" />
      {sep}
      <Stat n={s.live} word="live" tip="streams live now" />
      {sep}
      <Stat n={s.watching} word="watching" tip="players on all streams" />
      {sep}
      <Stat n={s.voice} word="voice" tip="people seated in voice" />
    </p>
  );
}
