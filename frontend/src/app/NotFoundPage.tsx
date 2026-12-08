import { PageFrame } from '@/shared-components/PageFrame';
import { useTabTitle } from '@/infra/use-tab-title';

export function NotFoundPage() {
  useTabTitle('not here');
  return (
    <PageFrame title="not here">
      <p className="text-textSecondary">that page does not exist.</p>
    </PageFrame>
  );
}
