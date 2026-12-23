import { legacyOperationalCaseHref } from '../../features/operations/operational-case-query';
import type { RoleKey } from './types';

const gmAnalyticsViews = new Set([
  'showroom-comparison',
  'consultant-ranking',
  'model-performance',
]);

/**
 * Sidebar pages that became tabs of another page. Returns the tab's URL for an
 * old slug, or null when the slug is still a page of its own.
 */
const financeLegacyViews: Record<string, string> = {
  'pending-documents': 'DOCUMENTS',
  applications: 'WITH_LENDER',
  disbursement: 'APPROVED',
};

const deliveryLegacyViews: Record<string, string> = {
  'pending-checklist': 'PREPARING',
  'ready-for-delivery': 'READY',
  delivered: 'DELIVERED',
  'delivery-photos': 'DELIVERED',
};

export function legacyTabbedPageHref(role: RoleKey, slug: string) {
  // System Administrator uses the Client Admin pages since 2026-12-23.
  if (role === 'system-administrator') {
    if (slug === 'branches-access') return '/system-administrator/branches';
    if (slug === 'master-data') return '/system-administrator/crm-configuration';
    return null;
  }
  // The Delivery desk (2026-12-17) made the planner a page again; the other old delivery
  // pages are tabs of Deliveries.
  if (role === 'delivery' || role === 'delivery-executive') {
    if (slug === 'delivery-planner') return null;
    const view = deliveryLegacyViews[slug];
    return view ? `/${role}/upcoming-deliveries?view=${view}` : null;
  }
  // The Accessories desk (2026-12-20): Stock Check is the Branch stock tab of Stock & Orders.
  if (role === 'accessories-manager' || role === 'accessories-executive')
    return slug === 'stock-check' ? `/${role}/stock?tab=stock` : null;
  // The Digital Marketing desk (2026-12-21): Social Posts is the Content Planner, Meta / Ad
  // Campaigns and Performance are Ads, AI Content / Image is AI Studio, and Lead Sources is the
  // Connections tab of Leads.
  if (role === 'digital-marketing' || role === 'digital-marketing-executive') {
    if (slug === 'social-posts') return `/${role}/content-planner`;
    if (slug === 'lead-sources') return `/${role}/lead-analytics?tab=ALERTS`;
    if (slug === 'campaigns' || slug === 'performance') return `/${role}/ads`;
    if (slug === 'ai-content-image') return `/${role}/ai-studio`;
    return null;
  }
  // The Exchange desk (2026-12-18) made Evaluations and Accepted Exchanges pages again.
  if (role === 'exchange' || role === 'exchange-executive') return null;
  // The Customer Relationship desk (2026-12-19): Complaints & Escalations is the Past deadline tab
  // of Customer Cases, and Reviews is a tab of Feedback & Reviews.
  if (role === 'customer-care' || role === 'customer-relationship-executive') {
    if (slug === 'complaints-escalations') return `/${role}/customer-cases?view=PAST_DEADLINE`;
    if (slug === 'reviews') return `/${role}/feedback?view=REVIEWS`;
    return null;
  }
  if (role === 'gm-sales' && gmAnalyticsViews.has(slug))
    return `/gm-sales/sales-performance?view=${slug}`;
  if ((role === 'finance' || role === 'finance-executive') && financeLegacyViews[slug])
    return `/${role}/finance-cases?view=${financeLegacyViews[slug]}`;
  return legacyOperationalCaseHref(role, slug);
}
