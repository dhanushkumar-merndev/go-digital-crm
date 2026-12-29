'use client';

import { Blocks } from 'lucide-react';
import { PageShell } from './page-header';
import { EmptyState } from './page-states';

/** Shown in place of a page whose module is turned off for the dealership. */
export function ModuleDisabledState({ title }: { title: string }) {
  return (
    <PageShell>
      <EmptyState
        icon={Blocks}
        title={`${title} is not enabled`}
        description="This module is turned off for your dealership. Your data is kept. Ask your Business Owner or Client Admin to contact Go Digital Marketing to turn it on."
      />
    </PageShell>
  );
}
