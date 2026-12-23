'use client';

import type { PageSpec } from '@/lib/domain';
import { PageHeader } from '@/components/shared/page-header';
import { SalesHandoffReport } from './sales-handoff-report';

/**
 * The admins have no sales Performance page of their own. This page carries the telecaller-to-sales handoff report, broken down by branch.
 */
export function ClientAdminBranchPerformance({ spec, role }: { spec: PageSpec; role: string }) {
  return (
    <div className="mx-auto w-full space-y-5">
      <PageHeader
        spec={{ ...spec, primaryAction: undefined }}
        description="How each branch hands qualified leads to Sales Consultants and how many reach a booking. Click a branch, telecaller or consultant to narrow the view."
      />
      <SalesHandoffReport preset="ORGANIZATION" leadBasePath={`/${role}/leads`} />
    </div>
  );
}
