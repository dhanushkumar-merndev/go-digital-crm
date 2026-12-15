import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { roleNavigation } from '../../src/config/navigation';
import { notificationDetailHref } from '../../src/lib/navigation/record-links';
import {
  insuranceExecutiveReportKinds,
  insuranceReportKinds,
} from '../../src/features/reports/report-export-query';

// Insurance desk (Insurance Manager + Insurance Executive), built 2026-12-15. The live flows run as
// the real demo users in tests/sql/insurance-flows.sql (npm run test:insurance:sql); these checks
// keep the owner decisions, the database contracts and the UI wiring in place.

const root = process.cwd();
const migrationsDir = join(root, 'backend/db/migrations');
const insuranceMigrations = readdirSync(migrationsDir)
  .filter((name) => name.startsWith('20261215') && name.includes('insurance'))
  .sort();
function migration(prefix: string) {
  const file = insuranceMigrations.find((name) => name.startsWith(prefix));
  if (!file) throw new Error(`migration ${prefix} missing`);
  return readFileSync(join(migrationsDir, file), 'utf8');
}
function source(path: string) {
  return readFileSync(join(root, path), 'utf8');
}

describe('Insurance migrations', () => {
  it('all seven are present', () => {
    expect(insuranceMigrations).toHaveLength(7);
  });
  it('never raise 40001 (conflicts are PT409)', () => {
    for (const name of insuranceMigrations) {
      expect(readFileSync(join(migrationsDir, name), 'utf8'), name).not.toContain("'40001'");
    }
    expect(migration('202612150006_')).toContain(
      "errcode = 'PT409', message = 'INSURANCE_CASE_VERSION_CONFLICT'",
    );
  });
  it('adds Proposal submitted and Own policy, keeping Quote shared', () => {
    const sql = migration('202612150002_');
    expect(sql).toContain("'PROPOSAL_SUBMITTED'");
    expect(sql).toContain("'OWN_POLICY'");
    expect(sql).toContain("'QUOTE_SHARED'");
  });
  it('the new tables are reached only through RPCs', () => {
    expect(migration('202612150002_')).toContain(
      "execute format('revoke all on table public.%I from anon, authenticated', table_name);",
    );
  });
  it('repairs the wrong vehicle links before validating the keys', () => {
    const sql = migration('202612150003_');
    expect(sql).toContain('validate constraint insurance_cases_vehicle_org_fk');
    expect(sql).toContain('validate constraint rto_cases_vehicle_org_fk');
  });
});

describe('Owner decisions (2026-12-15)', () => {
  it('every booking opens an insurance case', () => {
    const sql = migration('202612150004_');
    expect(sql).toContain('create trigger bookings_sync_insurance_case');
    expect(sql).not.toContain('finance_required');
  });
  it('an own policy counts as insured, like an issued one', () => {
    expect(migration('202612150002_')).toContain(
      "case_row.status in ('POLICY_ISSUED', 'OWN_POLICY')",
    );
    expect(migration('202612150007_')).toContain(
      "when 'INSURANCE' then upper(target_status) in ('POLICY_ISSUED', 'OWN_POLICY', 'CANCELLED')",
    );
  });
  it('third-party cover (Section I) is mandatory', () => {
    expect(migration('202612150002_')).toContain(
      "('SECTION_TP', 'Section I: Third-party liability', 'SECTION', true",
    );
    expect(migration('202612150006_')).toContain("message = 'INSURANCE_MANDATORY_COVER_MISSING'");
  });
  it('no proposal without the Customer Option Form, KYC and the car numbers', () => {
    const sql = migration('202612150006_');
    expect(sql).toContain("message = 'INSURANCE_OPTION_FORM_REQUIRED'");
    expect(sql).toContain("message = 'INSURANCE_DOCUMENTS_PENDING'");
    expect(sql).toContain("message = 'INSURANCE_CAR_NOT_ALLOCATED'");
  });
  it('only an Insurance Manager-level person assigns and sees payout', () => {
    expect(migration('202612150006_')).toContain("message = 'INSURANCE_LEAD_REQUIRED'");
    expect(migration('202612150005_')).toContain("'payout', case when include_payout then");
    expect(migration('202612150007_')).toContain(
      "if normalized_key = 'INSURANCE_PAYOUT' and not app_private.is_insurance_lead",
    );
  });
  it('an executive works only their own cases', () => {
    expect(migration('202612150006_')).toContain("message = 'INSURANCE_CASE_NOT_YOURS'");
  });
  it('the Sales Consultant may upload KYC files on the booking’s case', () => {
    expect(migration('202612150007_')).toContain("The booking''s Sales Consultant (insurance plan");
    expect(migration('202612150006_')).toContain('app_private.can_attach_insurance_document');
  });
  it('the old operations desk no longer changes Insurance cases', () => {
    expect(migration('202612150007_')).toContain("message = \\'USE_INSURANCE_DESK\\'");
  });
  it('RTO and Delivery see the insured flag', () => {
    expect(migration('202612150007_')).toContain(
      "'insured', app_private.booking_insured(page_row.booking_id)",
    );
  });
  it('RTO cannot register and Delivery cannot hand over an uninsured car', () => {
    const sql = migration('202612150008_');
    expect(sql).toContain("normalized_status in ('SUBMITTED', 'IN_PROCESS', 'REGISTERED')");
    expect(sql).toContain("normalized_status in ('READY', 'SCHEDULED', 'DELIVERED')");
    expect(sql).toContain("'RTO_NEEDS_INSURANCE' else 'DELIVERY_NEEDS_INSURANCE'");
    expect(source('src/features/operations/operational-case-workspace.tsx')).toContain(
      'RTO_NEEDS_INSURANCE:',
    );
  });
});

describe('Insurance UI wiring', () => {
  it('both roles have the six pages', () => {
    for (const role of ['insurance', 'insurance-executive'] as const) {
      const slugs = roleNavigation[role].items.map((item) => item.slug);
      expect(slugs).toEqual([
        'dashboard',
        'insurance-cases',
        'insurers',
        'renewals',
        'reports',
        'my-performance',
      ]);
    }
  });
  it('the desk routes every page', () => {
    expect(source('src/app/[role]/[[...slug]]/page.tsx')).toContain(
      'insuranceDeskSlugs.includes(slug[0])',
    );
    expect(source('src/features/insurance/insurance-desk.tsx')).toContain("'renewals'");
  });
  it('executives get every report but Payout', () => {
    expect(insuranceReportKinds).toContain('INSURANCE_PAYOUT');
    expect(insuranceExecutiveReportKinds).not.toContain('INSURANCE_PAYOUT');
    expect(insuranceExecutiveReportKinds).toHaveLength(insuranceReportKinds.length - 1);
  });
  it('notifications open the case on Insurance Cases', () => {
    const id = '00000000-0000-4000-8000-000000000001';
    expect(notificationDetailHref('insurance', 'insurance_case', id)).toBe(
      `/insurance/insurance-cases?view=ALL&case=${id}`,
    );
    expect(notificationDetailHref('sales-consultant', 'insurance_case', id)).toBeNull();
    expect(source('backend/crates/crm-worker/src/tasks/push.rs')).toContain('"insurance_case"');
  });
  it('the quote total matches the server: OD + TP + PA + add-ons + GST − discount', () => {
    const api = source('src/features/insurance/insurance-api.ts');
    expect(api).toContain('export function quoteTotal(');
    expect(api).toContain('(quote.gst_amount || 0) -\n    (quote.discount_amount || 0)');
    expect(migration('202612150006_')).toContain('od + tp + pa + addon_total + gst - discount');
  });
  it('Sales sees the insurance card next to the finance card', () => {
    expect(source('src/features/sales/booking-payments-sheet.tsx')).toContain(
      '<InsuranceStatusCard',
    );
    expect(source('src/features/customers/customer-operational-cases.tsx')).toContain(
      '<InsuranceStatusCard',
    );
  });
});
