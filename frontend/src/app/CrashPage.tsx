import { useEffect } from 'react';
import { isRouteErrorResponse, useRouteError } from 'react-router-dom';

import { reloadOnChunkError } from '@/infra/chunk-reload';
import { Button } from '@/shared-components/Button';
import { HomeLink } from '@/shared-components/PageFrame';

export function CrashPage() {
  const err = useRouteError();
  useEffect(() => {
    void reloadOnChunkError(err);
  }, [err]);
  const message = isRouteErrorResponse(err) ? `${err.status} ${err.statusText}` : err instanceof Error ? err.message : String(err);
  return (
    <main className="mx-auto max-w-[960px] px-5 pb-16 pt-6">
      <header className="mb-6 flex flex-wrap items-center gap-4 border-b border-primaryStroke pb-4">
        <HomeLink reload />
        <h1 className="min-w-0 border-l-4 border-decrease pl-3 text-[1.75rem] font-semibold leading-tight">something broke</h1>
      </header>
      <p className="text-textSecondary">a report went out. a reload usually fixes it.</p>
      <pre id="crash" className="mt-3 whitespace-pre-wrap text-sm text-textTertiary [overflow-wrap:anywhere]">
        {message}
      </pre>
      <Button variant="primary" className="mt-5" onClick={() => location.reload()}>
        reload
      </Button>
    </main>
  );
}
