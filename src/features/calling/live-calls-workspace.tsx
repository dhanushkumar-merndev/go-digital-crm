'use client';

import { PageHeader, PageShell } from '@/components/shared/page-header';
import type { PageSpec } from '@/lib/domain';
import { VoiceLiveBoard } from './voice-live-board';

/** Team Manager and Sales Manager: calls in progress and who is online, read only. */
export function LiveCallsWorkspace({ spec }: { spec: PageSpec }) {
  return (
    <PageShell>
      <PageHeader
        spec={spec}
        description="Calls in progress and who is online to take them. Refreshes every 5 seconds."
      />
      <VoiceLiveBoard />
    </PageShell>
  );
}
