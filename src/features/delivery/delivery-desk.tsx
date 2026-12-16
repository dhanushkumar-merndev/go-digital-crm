import type { PageSpec } from '@/lib/domain';
import { DeliveryCasesWorkspace } from './delivery-cases-workspace';
import { DeliveryDashboard } from './delivery-dashboard';
import { DeliveryFeedbackWorkspace } from './delivery-feedback-workspace';
import { DeliveryPerformance } from './delivery-performance';
import { DeliveryPlanner } from './delivery-planner';

// The Delivery desk (docs/delivery/README.md) for the Delivery Manager (`delivery`) and the
// Delivery Executive (`delivery-executive`). Each sidebar page maps to one component here;
// Reports is the report workspace.

export const deliveryDeskSlugs = [
  'dashboard',
  'upcoming-deliveries',
  'delivery-planner',
  'feedback',
  'my-performance',
];

const descriptions: Record<string, string> = {
  dashboard:
    'Cars to hand over across your branches: what blocks each car, today’s slots, late deliveries and the team.',
  'upcoming-deliveries':
    'Every booking’s delivery: readiness, PDI, preparation, documents, slot and handover with a gate pass.',
  'delivery-planner':
    'Delivery bays by day and week: book free slots, see what is ready, set bay hours.',
  feedback: 'Ask delivered customers how the delivery went and follow up low ratings.',
  'my-performance':
    'Cars you delivered, on time against the promised date, PDIs passed, slots moved and ratings.',
};

export function DeliveryDesk({ spec, role, slug }: { spec: PageSpec; role: string; slug: string }) {
  const page = { ...spec, description: descriptions[slug] ?? spec.description };
  if (slug === 'dashboard') return <DeliveryDashboard spec={page} role={role} />;
  if (slug === 'upcoming-deliveries') return <DeliveryCasesWorkspace spec={page} />;
  if (slug === 'delivery-planner') return <DeliveryPlanner spec={page} />;
  if (slug === 'feedback') return <DeliveryFeedbackWorkspace spec={page} />;
  return <DeliveryPerformance spec={page} />;
}
