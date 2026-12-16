import { describe, expect, it } from 'vitest';
import { roleHasNavigationSlug, roleKeys } from '../../src/config/navigation';
import { legacyTabbedPageHref } from '../../src/config/navigation/legacy-redirects';
import {
  operationalCaseRoute,
  operationalCaseTabs,
} from '../../src/features/operations/operational-case-query';

// Tabs of the Finance Cases list (src/features/finance/finance-api.ts `caseViews`).
const financeViews = [
  'MINE',
  'UNASSIGNED',
  'ATTENTION',
  'DOCUMENTS',
  'WITH_LENDER',
  'APPROVED',
  'DISBURSED',
  'CLOSED',
  'ALL',
];

// Tabs of the Deliveries list (src/features/delivery/delivery-api.ts `caseViews`).
const deliveryViews = [
  'MINE',
  'UNASSIGNED',
  'ATTENTION',
  'WAITING',
  'PREPARING',
  'READY',
  'SLOTTED',
  'TODAY',
  'DELIVERED',
  'CLOSED',
  'ALL',
];

const retired: Array<[string, string, string]> = [
  // The Finance desk (2026-12-14) has its own case list, whose tabs are `?view=`.
  ['finance', 'pending-documents', '/finance/finance-cases?view=DOCUMENTS'],
  ['finance', 'applications', '/finance/finance-cases?view=WITH_LENDER'],
  ['finance', 'disbursement', '/finance/finance-cases?view=APPROVED'],
  ['finance-executive', 'applications', '/finance-executive/finance-cases?view=WITH_LENDER'],
  // The Delivery desk (2026-12-17): Deliveries tabs are `?view=`; the planner is a page again.
  ['delivery', 'pending-checklist', '/delivery/upcoming-deliveries?view=PREPARING'],
  ['delivery', 'ready-for-delivery', '/delivery/upcoming-deliveries?view=READY'],
  ['delivery', 'delivered', '/delivery/upcoming-deliveries?view=DELIVERED'],
  ['delivery', 'delivery-photos', '/delivery/upcoming-deliveries?view=DELIVERED'],
  [
    'delivery-executive',
    'ready-for-delivery',
    '/delivery-executive/upcoming-deliveries?view=READY',
  ],
];

describe('operational desk queues are tabs of one case list', () => {
  it('redirects every retired queue page to its tab and drops it from the sidebar', () => {
    for (const [role, slug, href] of retired) {
      expect(legacyTabbedPageHref(role as never, slug)).toBe(href);
      expect(roleHasNavigationSlug(role, slug)).toBe(false);
    }
  });

  it('leaves live pages alone', () => {
    for (const [role, slug] of [
      ['finance', 'finance-cases'],
      ['finance', 'my-performance'],
      ['delivery', 'upcoming-deliveries'],
      ['delivery', 'delivery-planner'],
      ['delivery-executive', 'delivery-planner'],
      ['sales-consultant', 'exchange'],
      ['delivery', 'feedback'],
      // The Exchange desk (2026-12-18) made Evaluations and Accepted Exchanges pages again.
      ['exchange', 'evaluations'],
      ['exchange', 'accepted-exchanges'],
      ['exchange-executive', 'evaluations'],
      ['exchange-executive', 'accepted-exchanges'],
    ])
      expect(legacyTabbedPageHref(role as never, slug)).toBeNull();
  });

  it('keeps the Exchange desk pages in both Exchange sidebars', () => {
    for (const role of ['exchange', 'exchange-executive'])
      for (const slug of [
        'dashboard',
        'exchange-requests',
        'evaluations',
        'accepted-exchanges',
        'reports',
        'my-performance',
      ])
        expect(roleHasNavigationSlug(role, slug), `${role}/${slug}`).toBe(true);
  });

  it('redirects only to a page that is still in the sidebar, with a status the desk has a tab for', () => {
    for (const role of roleKeys)
      for (const slug of ['pending-documents', 'evaluations', 'delivery-planner', 'delivered']) {
        const href = legacyTabbedPageHref(role, slug);
        if (!href) continue;
        const [path, search] = href.split('?');
        const target = path.split('/')[2];
        expect(roleHasNavigationSlug(role, target)).toBe(true);
        if (role === 'finance' || role === 'finance-executive') {
          expect(financeViews).toContain(new URLSearchParams(search).get('view'));
          continue;
        }
        if (role === 'delivery' || role === 'delivery-executive') {
          expect(deliveryViews).toContain(new URLSearchParams(search).get('view'));
          continue;
        }
        const route = operationalCaseRoute(role, target);
        const status = new URLSearchParams(search).get('status');
        expect(operationalCaseTabs[route!.department].map((tab) => tab.status)).toContain(status);
      }
  });
});
