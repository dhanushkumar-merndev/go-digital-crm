import type { PageSpec } from '@/lib/domain';
import { RtoCasesWorkspace } from './rto-cases-workspace';
import { RtoDashboard } from './rto-dashboard';
import { RtoOfficesPage } from './rto-offices';
import { RtoPerformance } from './rto-performance';
import { RtoPlatesRc } from './rto-plates-rc';

// The RTO desk (docs/rto/README.md) for the RTO Manager (`rto`) and the RTO Executive
// (`rto-executive`). Each sidebar page maps to one component here; Reports is the report workspace.

export const rtoDeskSlugs = [
  'dashboard',
  'rto-cases',
  'plates-rc',
  'rto-offices',
  'my-performance',
];

const descriptions: Record<string, string> = {
  dashboard:
    'Cars to register across your branches: what blocks delivery, what is on Vahan, plates and RC cards.',
  'rto-cases':
    'Every booking’s registration: papers, road tax and fees, Vahan, temporary registration and number.',
  'plates-rc':
    'Number plates to order, fit and upload on Vahan; RC cards to receive and hand over.',
  'rto-offices': 'RTO offices per branch, the document checklist, tax and fee rates, and settings.',
  'my-performance':
    'Cases you applied, numbers allotted, queries, plates fitted and RC cards handed.',
};

export function RtoDesk({ spec, role, slug }: { spec: PageSpec; role: string; slug: string }) {
  const page = { ...spec, description: descriptions[slug] ?? spec.description };
  if (slug === 'dashboard') return <RtoDashboard spec={page} role={role} />;
  if (slug === 'rto-cases') return <RtoCasesWorkspace spec={page} />;
  if (slug === 'plates-rc') return <RtoPlatesRc spec={page} />;
  if (slug === 'rto-offices') return <RtoOfficesPage spec={page} />;
  return <RtoPerformance spec={page} />;
}
