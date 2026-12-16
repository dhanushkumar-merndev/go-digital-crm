import type { PageSpec } from '@/lib/domain';
import { CareCallsWorkspace } from './care-calls-workspace';
import { CareCasesWorkspace } from './care-cases-workspace';
import { CareDashboard } from './care-dashboard';
import { CareFeedbackWorkspace } from './care-feedback-workspace';
import { CarePerformance } from './care-performance';

// The Customer Relationship desk (docs/customer-relationship/README.md) for the Customer
// Relationship Manager (`customer-care`) and Executive (`customer-relationship-executive`). Each
// sidebar page maps to one component here; Reports is the report workspace.

export const customerRelationshipDeskSlugs = [
  'dashboard',
  'follow-ups',
  'customer-cases',
  'feedback',
  'my-performance',
];

const descriptions: Record<string, string> = {
  dashboard:
    'Calls to make today, complaints and their deadlines, the customer score and Google reviews across your branches.',
  'follow-ups':
    'Calls after delivery on day 1, 7 and 30, and birthday, car anniversary, service and insurance renewal calls.',
  'customer-cases':
    'Complaints and queries: send to the department that must act, call the customer back, close when they are satisfied.',
  feedback:
    'Feedback forms customers filled, low ratings and the complaints they opened, and Google reviews.',
  'my-performance':
    'Calls you made, customers reached, their scores, and cases resolved within the deadline.',
};

export function CustomerRelationshipDesk({
  spec,
  role,
  slug,
}: {
  spec: PageSpec;
  role: string;
  slug: string;
}) {
  const page = { ...spec, description: descriptions[slug] ?? spec.description };
  if (slug === 'dashboard') return <CareDashboard spec={page} role={role} />;
  if (slug === 'follow-ups') return <CareCallsWorkspace spec={page} />;
  if (slug === 'customer-cases') return <CareCasesWorkspace spec={page} />;
  if (slug === 'feedback') return <CareFeedbackWorkspace spec={page} />;
  return <CarePerformance spec={page} />;
}
