import type { PageSpec } from '@/lib/domain';
import { ExchangeCasesWorkspace } from './exchange-cases-workspace';
import { ExchangeDashboard } from './exchange-dashboard';
import { ExchangeEvaluations } from './exchange-evaluations';
import { ExchangePerformance } from './exchange-performance';

// The Exchange desk (docs/exchange/README.md) for the Exchange Manager (`exchange`) and the
// Exchange Executive (`exchange-executive`). Each sidebar page maps to one component here;
// Reports is the report workspace.

export const exchangeDeskSlugs = [
  'dashboard',
  'exchange-requests',
  'evaluations',
  'accepted-exchanges',
  'my-performance',
];

const descriptions: Record<string, string> = {
  dashboard:
    'Old cars to value across your branches: what needs action, inspections today, offers out and cars to take in.',
  'exchange-requests':
    'Every old car Sales asked about: inspection, price, offer, pickup with the papers and the RC transfer.',
  evaluations: 'Inspections booked by day, requests still to book, and cars inspected lately.',
  'accepted-exchanges':
    'Old cars the customer agreed to sell: pickup, papers, loan payoff, credit to the booking and RC transfer.',
  'my-performance':
    'Inspections you did, offers made and accepted, cars taken in and transfers completed.',
};

export function ExchangeDesk({ spec, role, slug }: { spec: PageSpec; role: string; slug: string }) {
  const page = { ...spec, description: descriptions[slug] ?? spec.description };
  if (slug === 'dashboard') return <ExchangeDashboard spec={page} role={role} />;
  if (slug === 'exchange-requests') return <ExchangeCasesWorkspace spec={page} preset="DESK" />;
  if (slug === 'accepted-exchanges')
    return <ExchangeCasesWorkspace spec={page} preset="ACCEPTED" />;
  if (slug === 'evaluations') return <ExchangeEvaluations spec={page} />;
  return <ExchangePerformance spec={page} />;
}
