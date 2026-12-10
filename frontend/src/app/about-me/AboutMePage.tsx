import { RiArrowLeftSLine } from '@remixicon/react';
import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';

import { type AboutPage, isBlank, pcolsOf } from '@/infra/about-blocks';
import { ApiError, api } from '@/infra/api';
import { cleanName, isValidName } from '@/infra/names';
import { useTabTitle } from '@/infra/use-tab-title';
import { Button, buttonClassName } from '@/shared-components/Button';
import { Face } from '@/shared-components/Face';
import { PageView } from '@/shared-components/about/PageView';

type Load = { kind: 'loading' } | { kind: 'page'; page: AboutPage } | { kind: 'none'; avatar: number | null } | { kind: 'failed' };

const GLOW = { backgroundImage: 'radial-gradient(120% 55% at 50% 0%, rgb(var(--primary-color) / 0.16), transparent 70%)' };

function useLivePage(name: string): [Load, () => void] {
  const [load, setLoad] = useState<Load>(isValidName(name) ? { kind: 'loading' } : { kind: 'none', avatar: null });
  const [tries, setTries] = useState(0);
  useEffect(() => {
    if (!isValidName(name)) return;
    let live = true;
    api
      .aboutBlocks(name)
      .then((page) => {
        if (!live) return;
        const shown = page.blocks.filter((b) => !isBlank(b, page.socials.links.length));
        setLoad(shown.length > 0 ? { kind: 'page', page } : { kind: 'none', avatar: page.avatar });
      })
      .catch((err: unknown) => {
        if (!live) return;
        setLoad(err instanceof ApiError && err.status >= 400 && err.status < 500 ? { kind: 'none', avatar: null } : { kind: 'failed' });
      });
    return () => {
      live = false;
    };
  }, [name, tries]);
  const retry = () => {
    setLoad({ kind: 'loading' });
    setTries((n) => n + 1);
  };
  return [load, retry];
}

function Body({ name }: { name: string }) {
  const [load, retry] = useLivePage(name);
  useTabTitle(`${name} · about`);
  return (
    <div id="about-page" className="min-h-dvh bg-background" style={GLOW}>
      <main className="mx-auto flex w-full max-w-[34rem] flex-col gap-4 px-4 pb-[calc(2.5rem+env(safe-area-inset-bottom))] pt-[calc(1rem+env(safe-area-inset-top))]">
        <header className="flex items-center gap-3">
          <Link
            id="about-page-stream"
            to={`/watch/${encodeURIComponent(name)}`}
            className={buttonClassName('secondary', 'gap-1 bg-background/60 pl-1.5 focus-visible:border-primaryBlue focus-visible:outline-none', 'sm')}
          >
            <RiArrowLeftSLine size={16} aria-hidden />
            stream
          </Link>
          <span className="ml-auto flex min-w-0 items-center gap-2">
            <span id="about-page-name" className="truncate text-sm font-semibold text-textPrimary">
              {name}
            </span>
            {load.kind === 'page' && <Face name={name} version={load.page.avatar} className="size-8 shrink-0 rounded-avatar text-sm" />}
          </span>
        </header>
        {load.kind === 'loading' && (
          <div id="about-page-loading" aria-busy="true" className="flex flex-col gap-2">
            {[0, 1, 2].map((i) => (
              <span key={i} className="block h-20 rounded-card bg-backgroundTertiary motion-safe:animate-pulse" />
            ))}
          </div>
        )}
        {load.kind === 'page' && (
          <section id={`about-${name}`} aria-label={`about ${name}`}>
            <PageView blocks={load.page.blocks} cols={load.page.cols} pcols={pcolsOf(load.page.pcols)} meta={load.page} name={name} phone id={`about-${name}`} />
          </section>
        )}
        {load.kind === 'none' && (
          <div id="about-page-empty" className="flex flex-col items-center gap-3 py-16 text-center">
            <Face name={name} version={load.avatar} className="size-16 rounded-avatar text-2xl" />
            <p className="text-sm text-textSecondary">nothing here yet</p>
          </div>
        )}
        {load.kind === 'failed' && (
          <div id="about-page-failed" className="flex flex-col items-center gap-3 py-16 text-center">
            <p className="text-sm text-textSecondary">could not load this page</p>
            <Button id="about-page-retry" size="sm" onClick={retry}>
              try again
            </Button>
          </div>
        )}
      </main>
    </div>
  );
}

export function AboutMePage() {
  const { name } = useParams<{ name: string }>();
  const clean = cleanName(name);
  return <Body key={clean} name={clean} />;
}
