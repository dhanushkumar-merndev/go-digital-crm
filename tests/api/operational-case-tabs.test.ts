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

const retired: Array<[string, string, string]> = [
  // The Finance desk (2026-12-14) has its own case list, whose tabs are `?view=`.
  ['finance', 'pending-documents', '/finance/finance-cases?view=DOCUMENTS'],
  ['finance', 'applications', '/finance/finance-cases?view=WITH_LENDER'],
  ['finance', 'disbursement', '/finance/finance-cases?view=APPROVED'],
  ['finance-executive', 'applications', '/finance-executive/finance-cases?view=WITH_LENDER'],
  ['exchange', 'evaluations', '/exchange/exchange-requests?status=INSPECTION_SCHEDULED'],
  ['exchange', 'accepted-exchanges', '/exchange/exchange-requests?status=ACCEPTED'],
  [
    'exchange-executive',
    'evaluations',
    '/exchange-executive/exchange-requests?status=INSPECTION_SCHEDULED',
  ],
  ['delivery', 'delivery-planner', '/delivery/upcoming-deliveries?status=SCHEDULED'],
  ['delivery', 'pending-checklist', '/delivery/upcoming-deliveries?status=CHECKLIST_PENDING'],
  ['delivery', 'ready-for-delivery', '/delivery/upcoming-deliveries?status=READY'],
  ['delivery', 'delivered', '/delivery/upcoming-deliveries?status=DELIVERED'],
  ['delivery', 'delivery-photos', '/delivery/upcoming-deliveries?status=DELIVERED'],
  [
    'delivery-executive',
    'ready-for-delivery',
    '/delivery-executive/upcoming-deliveries?status=READY',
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
      ['sales-consultant', 'exchange'],
      ['delivery', 'feedback'],
    ])
      expect(legacyTabbedPageHref(role as never, slug)).toBeNull();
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
        const route = operationalCaseRoute(role, target);
        const status = new URLSearchParams(search).get('status');
        expect(operationalCaseTabs[route!.department].map((tab) => tab.status)).toContain(status);
      }
  });
});
