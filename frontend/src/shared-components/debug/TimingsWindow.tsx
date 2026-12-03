import { RiRestartLine } from '@remixicon/react';
import { useAtomValue } from 'jotai';
import { useEffect } from 'react';

import { closeTimings, timingsOpenAtom } from '@/infra/atoms/inspector-atoms';
import { timings } from '@/infra/debug/collect';
import type { TimingsCollector } from '@/infra/debug/collector';
import { METRIC_GROUPS, METRICS } from '@/infra/debug/rings';
import { summarize } from '@/infra/debug/stats';
import { DebugPanel } from '@/shared-components/debug/DebugPanel';
import { Legend, type MetricGroupRows, TimingsView } from '@/shared-components/debug/TimingsView';
import { useCollected } from '@/shared-components/debug/useCollected';
import { Tooltip } from '@/shared-components/Tooltip';

function timingGroups(c: TimingsCollector): MetricGroupRows[] {
  const t = c.timings;
  const groups: MetricGroupRows[] = METRIC_GROUPS.map((group) => ({
    group,
    rows: METRICS.filter((m) => m.group === group)
      .map((m) => {
        const recent = t?.values(m.key) ?? [];
        return { key: m.key, label: m.label, summary: summarize(recent), recent };
      })
      .filter((r) => r.summary.n > 0)
  }));
  const api = c.api;
  const rows = api
    ? [...api.routes.keys()]
        .map((key) => {
          const recent = api.values(key);
          return { key, label: key, summary: summarize(recent), recent, errors: api.errors(key) };
        })
        .sort((a, b) => b.summary.n - a.summary.n || (a.key < b.key ? -1 : 1))
    : [];
  groups.push({ group: 'api', rows });
  return groups;
}

export function TimingsWindow() {
  const open = useAtomValue(timingsOpenAtom);
  return open ? <TimingsPanel /> : null;
}

function TimingsPanel() {
  const c = useCollected(timings);
  useEffect(() => {
    document.getElementById('timings-close')?.focus();
  }, []);
  return (
    <DebugPanel
      id="timings"
      label="timings"
      actions={
        <>
          <Legend />
          <Tooltip content="reset all">
            <button
              id="timings-reset"
              type="button"
              aria-label="reset all"
              onClick={() => timings.reset()}
              className="flex h-7 w-7 items-center justify-center rounded-control border border-transparent hover:border-primaryBlue hover:text-primaryBlue"
            >
              <RiRestartLine aria-hidden size={16} />
            </button>
          </Tooltip>
        </>
      }
      place="left-auto right-16 top-16 h-[min(440px,calc(100dvh-8rem))] w-[min(600px,calc(100vw-8rem))]"
      onClose={closeTimings}
    >
      <TimingsView groups={timingGroups(c)} onDrop={(key) => timings.drop(key)} />
    </DebugPanel>
  );
}
