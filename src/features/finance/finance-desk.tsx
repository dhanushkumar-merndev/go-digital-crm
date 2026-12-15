import { ErrorState } from '@/components/shared/page-states';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import type { PageSpec } from '@/lib/domain';
import { FinanceActivityLog } from './finance-activity-log';
import { FinanceCasesWorkspace } from './finance-cases-workspace';
import { FinanceDashboard } from './finance-dashboard';
import { FinanceLendersPage } from './finance-lenders';
import { FinancePerformance } from './finance-performance';

// The Finance desk (docs/finance/README.md) for the Finance Manager (`finance`) and the Finance
// Executive (`finance-executive`). Each sidebar page maps to one component here.

export const financeDeskSlugs = [
  'dashboard',
  'finance-cases',
  'lenders',
  'my-performance',
  'activity-log',
];

const descriptions: Record<string, string> = {
  dashboard: 'Loans in progress across your branches: what needs action, where cases are, lenders.',
  'finance-cases':
    'Every finance case from a booking: documents, lenders, approval, DO and disbursement.',
  lenders: 'Banks and NBFCs the desk works with, their schemes, and the document checklist.',
  'my-performance': 'Cases you took, sent, got approved and paid out, by day and by lender.',
  'activity-log': 'Every Finance action, who did it and when.',
};

export function FinanceDesk({ spec, role, slug }: { spec: PageSpec; role: string; slug: string }) {
  const page = { ...spec, description: descriptions[slug] ?? spec.description };
  if (slug === 'dashboard') return <FinanceDashboard spec={page} role={role} />;
  if (slug === 'finance-cases') return <FinanceCasesWorkspace spec={page} />;
  if (slug === 'lenders') return <FinanceLendersPage spec={page} />;
  if (slug === 'my-performance') return <FinancePerformance spec={page} />;
  if (slug === 'activity-log' && role === 'finance') return <FinanceActivityLog spec={page} />;
  return (
    <PageShell>
      <PageHeader spec={page} />
      <ErrorState title="This page is for the Finance Manager" reference="GDM-FINANCE-PAGE" />
    </PageShell>
  );
}
