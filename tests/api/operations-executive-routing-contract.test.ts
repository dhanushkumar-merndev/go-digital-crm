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

// Finance (2026-12-14), Insurance (2026-12-15), RTO (2026-12-16) and Delivery (2026-12-17) have
// their own desks (src/features/finance/finance-desk.tsx, src/features/insurance/insurance-desk.tsx,
// src/features/rto/rto-desk.tsx, src/features/delivery/delivery-desk.tsx), checked below.
const executiveDesks: Array<[RoleKey, RoleKey]> = [['exchange-executive', 'exchange']];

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

  it('the Insurance Executive reaches every page its menu offers through the Insurance desk', () => {
    const desk = readFileSync(
      join(process.cwd(), 'src/features/insurance/insurance-desk.tsx'),
      'utf8',
    );
    const route = readFileSync(join(process.cwd(), 'src/app/[role]/[[...slug]]/page.tsx'), 'utf8');
    for (const item of roleNavigation['insurance-executive'].items) {
      // Reports is the shared export page, which lists the Insurance report kinds.
      if (item.slug === 'reports') expect(route).toContain('insuranceExecutiveReportKinds');
      else expect(desk, `insurance-executive/${item.slug}`).toContain(`'${item.slug}'`);
    }
  });

  it('the RTO Executive reaches every page its menu offers through the RTO desk', () => {
    const desk = readFileSync(join(process.cwd(), 'src/features/rto/rto-desk.tsx'), 'utf8');
    const route = readFileSync(join(process.cwd(), 'src/app/[role]/[[...slug]]/page.tsx'), 'utf8');
    for (const item of roleNavigation['rto-executive'].items) {
      // Reports is the shared export page, which lists the RTO report kinds.
      if (item.slug === 'reports') expect(route).toContain('rtoExecutiveReportKinds');
      else expect(desk, `rto-executive/${item.slug}`).toContain(`'${item.slug}'`);
    }
  });

  it('the Delivery Executive reaches every page its menu offers through the Delivery desk', () => {
    const desk = readFileSync(
      join(process.cwd(), 'src/features/delivery/delivery-desk.tsx'),
      'utf8',
    );
    const route = readFileSync(join(process.cwd(), 'src/app/[role]/[[...slug]]/page.tsx'), 'utf8');
    for (const item of roleNavigation['delivery-executive'].items) {
      // Reports is the shared export page, which lists the Delivery report kinds.
      if (item.slug === 'reports') expect(route).toContain('deliveryExecutiveReportKinds');
      else expect(desk, `delivery-executive/${item.slug}`).toContain(`'${item.slug}'`);
    }
  });

  it('does not widen any other role into an operational desk', () => {
    expect(operationalCaseRoute('telecaller', 'finance-cases')).toBeNull();
    expect(operationalCaseRoute('sales-consultant', 'disbursement')).toBeNull();
    expect(operationalCaseRoute('customer-relationship-executive', 'customer-cases')).toBeNull();
  });
});
