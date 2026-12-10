import { useEffect, useState } from 'react';

import { type AboutPage, isBlank } from '@/infra/about-blocks';
import { api } from '@/infra/api';
import { Button } from '@/shared-components/Button';
import { useAboutBar } from '@/shared-components/about/AboutBar';
import { type AboutDocValue, useAboutDoc } from '@/shared-components/about/AboutDoc';
import { useNarrow } from '@/shared-components/about/AboutGrid';
import { AboutEditor } from '@/shared-components/about/AboutEditor';
import { PageView } from '@/shared-components/about/PageView';

interface AboutProps {
  name: string;
  edit?: boolean;
  editing?: boolean;
  onEditing?: (on: boolean) => void;
  id?: string;
}

export function About(props: AboutProps) {
  const doc = useAboutDoc();
  return doc ? <AboutDraft name={props.name} id={props.id} doc={doc} /> : <AboutLive {...props} />;
}

function AboutDraft({ name, id, doc }: { name: string; id?: string; doc: AboutDocValue }) {
  const box = id ?? `about-${name}`;
  const [frame, setFrame] = useState<HTMLDivElement | null>(null);
  const narrow = useNarrow(frame);
  const phone = doc.phone ?? narrow;
  const shown = doc.blocks.filter((b) => !isBlank(b, doc.meta.socials.links.length));
  if (shown.length === 0) {
    return (
      <p ref={setFrame} id={box} data-draft className="text-sm text-textSecondary">
        {name} hasn't made a page yet.
      </p>
    );
  }
  return (
    <div ref={setFrame} data-draft className="flex flex-col gap-3">
      <section id={box} aria-label={`about ${name}`}>
        <PageView blocks={doc.blocks} cols={doc.cols} meta={doc.meta} name={name} phone={phone} id={box} />
      </section>
    </div>
  );
}

function AboutLive({ name, edit = false, editing = false, onEditing, id }: AboutProps) {
  const box = id ?? `about-${name}`;
  const [page, setPage] = useState<AboutPage | null>(null);
  const [failed, setFailed] = useState(false);
  const [tries, setTries] = useState(0);
  const [draft, setDraft] = useState<AboutPage | null>(null);
  const [draftError, setDraftError] = useState('');
  const [draftTries, setDraftTries] = useState(0);
  const [pending, setPending] = useState(false);
  const [frame, setFrame] = useState<HTMLDivElement | null>(null);
  const phone = useNarrow(frame);
  const bar = useAboutBar();

  useEffect(() => {
    let live = true;
    api
      .aboutBlocks(name)
      .then((p) => {
        if (live) setPage(p);
      })
      .catch(() => {
        if (live) setFailed(true);
      });
    return () => {
      live = false;
    };
  }, [name, tries]);

  useEffect(() => {
    if (!edit || editing) return;
    let live = true;
    api
      .aboutDraft(name)
      .then((d) => {
        if (live) setPending(Boolean(d.changed));
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [edit, editing, name]);

  useEffect(() => {
    if (!editing) return;
    let live = true;
    api
      .aboutDraft(name)
      .then((d) => {
        if (!live) return;
        setDraftError('');
        setDraft(d);
      })
      .catch((err: unknown) => {
        if (live) setDraftError(err instanceof Error && err.message ? err.message : 'could not open the editor');
      });
    return () => {
      live = false;
    };
  }, [editing, name, draftTries]);

  if (failed) {
    return (
      <div id={box} data-failed className="flex items-center gap-2">
        <span className="text-textSecondary">could not load the page.</span>
        <Button
          id="about-retry"
          size="sm"
          onClick={() => {
            setFailed(false);
            setTries((n) => n + 1);
          }}
        >
          try again
        </Button>
      </div>
    );
  }

  if (editing && draftError) {
    return (
      <section id={box} aria-label={`edit about ${name}`}>
        <div id="about-editor-error" className="flex flex-wrap items-center gap-2 rounded-card border border-primaryStroke p-3">
          <span role="alert" className="min-w-0 flex-1 truncate text-sm text-textSecondary">
            {draftError}
          </span>
          <Button
            id="about-editor-retry"
            size="sm"
            onClick={() => {
              setDraftError('');
              setDraftTries((n) => n + 1);
            }}
          >
            retry
          </Button>
          <Button id="about-editor-close" size="sm" onClick={() => onEditing?.(false)}>
            close
          </Button>
        </div>
      </section>
    );
  }

  if (editing && (!draft || !page)) {
    return (
      <section id={box} aria-label={`edit about ${name}`} aria-busy="true">
        <div id="about-editor-loading" className="flex flex-col gap-3">
          {!bar && (
            <div className="flex gap-2">
              <span className="h-7 w-32 rounded-control bg-backgroundTertiary motion-safe:animate-pulse" />
              <span className="ml-auto h-7 w-20 rounded-control bg-backgroundTertiary motion-safe:animate-pulse" />
            </div>
          )}
          {[0, 1, 2].map((i) => (
            <span key={i} className="block h-20 rounded-card bg-backgroundTertiary motion-safe:animate-pulse" />
          ))}
        </div>
      </section>
    );
  }

  if (!page) return null;

  if (editing && draft) {
    return (
      <section id={box} aria-label={`edit about ${name}`}>
        <AboutEditor
          name={name}
          start={draft}
          meta={page}
          live={page}
          onClose={(live, left) => {
            setDraft(null);
            setPending(left);
            onEditing?.(false);
            if (live) setPage({ ...live, changed: undefined });
          }}
        />
      </section>
    );
  }

  const shown = page.blocks.filter((b) => !isBlank(b, page.socials.links.length));
  const draftBar = edit && pending && (
    <div id="about-draft-bar" className="flex items-center gap-2 rounded-card border border-primaryStroke px-3 py-2">
      <span className="min-w-0 flex-1 truncate text-sm text-textSecondary">draft not published</span>
      <Button id="about-draft-edit" size="sm" onClick={() => onEditing?.(true)}>
        edit
      </Button>
    </div>
  );

  if (shown.length === 0) {
    if (!edit) {
      return (
        <p id={box} className="text-sm text-textSecondary">
          {name} hasn't made a page yet.
        </p>
      );
    }
    return (
      <div ref={setFrame} id={box} data-empty className="flex flex-col gap-3">
        {draftBar}
        <p className="text-sm text-textSecondary">nothing on your about yet.</p>
      </div>
    );
  }

  return (
    <div ref={setFrame} className="flex flex-col gap-3">
      {draftBar}
      <section id={box} aria-label={`about ${name}`}>
        <PageView blocks={page.blocks} cols={page.cols} meta={page} name={name} phone={phone} id={box} />
      </section>
    </div>
  );
}
