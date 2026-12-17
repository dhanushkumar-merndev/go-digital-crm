import type { PageSpec } from '@/lib/domain';
import { AccessoryCatalogue } from './accessories-catalogue';
import { AccessoryCounterSales } from './accessories-counter-sales';
import { AccessoriesDashboardPage } from './accessories-dashboard';
import { AccessoryJobsWorkspace } from './accessories-jobs-workspace';
import { AccessoriesPerformance } from './accessories-performance';
import { AccessoryStockOrders } from './accessories-stock-orders';

// The Accessories desk (docs/accessories/README.md) for the Accessories Manager
// (`accessories-manager`) and the Accessories Executive (`accessories-executive`). Each sidebar
// page maps to one component here; Reports is the report workspace.

export const accessoriesDeskSlugs = [
  'dashboard',
  'fitting-jobs',
  'counter-sales',
  'stock',
  'catalogue',
  'my-performance',
];

const descriptions: Record<string, string> = {
  dashboard: 'What to fit and what is stuck, accessory sales this month and what needs approval.',
  'fitting-jobs':
    'Every booked car with accessories, and counter sales to fit: parts, fitting, quality check.',
  'counter-sales':
    'Accessories sold over the counter after delivery, with the payment and the DMS bill number.',
  stock: 'Branch stock, what to reorder, supplier orders and suppliers, and every stock movement.',
  catalogue: 'Items with MRP, cost and the models they fit; packs per model that Sales picks.',
  'my-performance': 'Jobs fitted, on time, quality check first time, counter sales and add-ons.',
};

export function AccessoriesDesk({
  spec,
  role,
  slug,
}: {
  spec: PageSpec;
  role: string;
  slug: string;
}) {
  const page = { ...spec, description: descriptions[slug] ?? spec.description };
  if (slug === 'dashboard') return <AccessoriesDashboardPage spec={page} role={role} />;
  if (slug === 'fitting-jobs') return <AccessoryJobsWorkspace spec={page} role={role} />;
  if (slug === 'counter-sales') return <AccessoryCounterSales spec={page} role={role} />;
  if (slug === 'stock') return <AccessoryStockOrders spec={page} />;
  if (slug === 'catalogue') return <AccessoryCatalogue spec={page} />;
  return <AccessoriesPerformance spec={page} />;
}
