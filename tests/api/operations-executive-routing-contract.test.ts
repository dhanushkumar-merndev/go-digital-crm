import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { roleNavigation } from '../../src/config/navigation';
import { operationalCaseRoute } from '../../src/features/operations/operational-case-query';
import type { RoleKey } from '../../src/config/navigation/types';

/*
 * 202609060016 created six operations executives and gave each a navigation
 * menu, but the catch-all route knew nothing about them: every operational item
 * fell through to `ProductionDataUnavailable`, so the menu was a set of dead
 * ends. An executive works the same desk as its manager, so each of its menu
 * entries has to resolve to that manager's department.
 */

// Finance has its own desk since 2026-12-14 (src/features/finance/finance-desk.tsx), checked below.
const executiveDesks: Array<[RoleKey, RoleKey]> = [
  ['insurance-executive', 'insurance'],
  ['rto-executive', 'rto'],
  ['exchange-executive', 'exchange'],
  ['delivery-executive', 'delivery'],
];

describe('operations executive routing', () => {
  it.each(executiveDesks)('%s reaches every page its menu offers', (executive) => {
    const items = roleNavigation[executive].items;
    expect(items.length).toBeGreaterThan(0);
    for (const item of items) {
      expect(
        operationalCaseRoute(executive, item.slug),
        `${executive}/${item.slug}`,
      ).not.toBeNull();
    }
  });

  it.each(executiveDesks)('%s resolves the same desk as its manager', (executive, manager) => {
    for (const item of roleNavigation[executive].items) {
      expect(operationalCaseRoute(executive, item.slug)).toEqual(
        operationalCaseRoute(manager, item.slug),
      );
    }
  });

  it('the Finance Executive reaches every page its menu offers through the Finance desk', () => {
    const desk = readFileSync(join(process.cwd(), 'src/features/finance/finance-desk.tsx'), 'utf8');
    const route = readFileSync(join(process.cwd(), 'src/app/[role]/[[...slug]]/page.tsx'), 'utf8');
    for (const item of roleNavigation['finance-executive'].items) {
      // Reports is the shared export page, which lists the Finance report kinds.
      if (item.slug === 'reports') expect(route).toContain('financeReportKinds');
      else expect(desk, `finance-executive/${item.slug}`).toContain(`'${item.slug}'`);
    }
  });

  it('does not widen any other role into an operational desk', () => {
    expect(operationalCaseRoute('telecaller', 'finance-cases')).toBeNull();
    expect(operationalCaseRoute('sales-consultant', 'disbursement')).toBeNull();
    expect(operationalCaseRoute('customer-relationship-executive', 'customer-cases')).toBeNull();
  });
});
