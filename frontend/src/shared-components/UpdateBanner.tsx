import { RiCloseLine } from '@remixicon/react';
import { useEffect, useState } from 'react';

import { FIRST_STEP, type InstallStep, type NativeUpdate, stepText, watchUpdates } from '@/infra/update-check';
import { Button } from '@/shared-components/Button';
import { Tooltip } from '@/shared-components/Tooltip';
import { UpdateDialog } from '@/shared-components/UpdateDialog';

type Install = { at: 'idle' } | { at: 'working'; step: InstallStep } | { at: 'failed'; open: boolean };

const ACTION = 'h-5 shrink-0 py-0 leading-none max-md:min-h-0';

const DISMISS =
  'flex h-5 w-5 shrink-0 items-center justify-center rounded-control border border-transparent text-background/80 hover:border-background/60 hover:text-background focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-background';

function holdSpace(el: HTMLDivElement | null) {
  const root = document.documentElement;
  if (!el) return;
  const measure = () => root.style.setProperty('--banner-h', `${el.getBoundingClientRect().height}px`);
  measure();
  root.style.setProperty('--safe-top', '0px');
  const observer = new ResizeObserver(measure);
  observer.observe(el);
  return () => {
    observer.disconnect();
    root.style.removeProperty('--banner-h');
    root.style.removeProperty('--safe-top');
  };
}

export function UpdateBanner() {
  const [build, setBuild] = useState<string | null>(null);
  const [native, setNative] = useState<NativeUpdate | null>(null);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [install, setInstall] = useState<Install>({ at: 'idle' });

  useEffect(() => watchUpdates(__BUILD__, setBuild, setNative), []);

  const shown = native ? `native:${native.version}` : build ? `web:${build}` : null;
  if (!shown || shown === dismissed) return null;

  const update = async () => {
    if (!native) return;
    setInstall({ at: 'working', step: FIRST_STEP });
    try {
      await native.install((step) => setInstall({ at: 'working', step }));
    } catch {
      setInstall({ at: 'failed', open: true });
    }
  };

  const text = !native
    ? 'A new version is out'
    : install.at === 'working'
      ? stepText(install.step)
      : install.at === 'failed'
        ? 'the update did not install'
        : `nodentity ${native.version} is out`;

  const view = install.at === 'working' ? install.step : install.at === 'failed' && install.open ? ({ phase: 'failed' } as const) : null;

  return (
    <>
      <div
        id="update-banner"
        ref={holdSpace}
        className="sticky top-0 z-40 grid min-h-7 w-full grid-cols-[1fr_minmax(0,auto)_1fr] items-center gap-2 bg-primaryBlue pb-1 pl-[calc(0.75rem+env(safe-area-inset-left))] pr-[calc(0.75rem+env(safe-area-inset-right))] pt-[calc(0.25rem+env(safe-area-inset-top))] font-sans text-sm text-background"
      >
        <span aria-hidden />
        <p role="status" className="min-w-0 truncate text-center font-medium">
          {text}
        </p>
        <div className="flex items-center justify-end gap-2">
          {!native && (
            <Button id="update-reload" size="sm" className={ACTION} onClick={() => location.reload()}>
              reload
            </Button>
          )}
          {native && install.at !== 'working' && (
            <Button id="update-install" size="sm" className={ACTION} onClick={() => void update()}>
              {install.at === 'failed' ? 'retry' : 'update and restart'}
            </Button>
          )}
          {install.at !== 'working' && (
            <Tooltip content="dismiss">
              <button id="update-dismiss" type="button" aria-label="dismiss" onClick={() => setDismissed(shown)} className={DISMISS}>
                <RiCloseLine aria-hidden size={16} />
              </button>
            </Tooltip>
          )}
        </div>
      </div>
      {native && view && <UpdateDialog version={native.version} view={view} onRetry={() => void update()} onClose={() => setInstall({ at: 'failed', open: false })} />}
    </>
  );
}
