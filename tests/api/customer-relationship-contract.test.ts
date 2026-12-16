import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { roleNavigation } from '../../src/config/navigation';
import { legacyTabbedPageHref } from '../../src/config/navigation/legacy-redirects';
import { notificationDetailHref, pushOpenHref } from '../../src/lib/navigation/record-links';
import {
  customerRelationshipExecutiveReportKinds,
  customerRelationshipReportKinds,
} from '../../src/features/reports/report-export-query';

// Customer Relationship desk (Customer Relationship Manager + Executive), built 2026-12-19. The live
// flows run as the real demo users in tests/sql/customer-relationship-flows.sql
// (npm run test:care:sql) and on screen in tests/e2e/customer-relationship-flow.spec.mjs
// (npm run test:e2e:care); these checks keep the owner decisions and the wiring in place.

const root = process.cwd();
const migrationsDir = join(root, 'backend/db/migrations');
const careMigrations = readdirSync(migrationsDir)
  .filter((name) => name.startsWith('20261219') && name.includes('customer_relationship'))
  .sort();
function migration(prefix: string) {
  const file = careMigrations.find((name) => name.startsWith(prefix));
  if (!file) throw new Error(`migration ${prefix} missing`);
  return readFileSync(join(migrationsDir, file), 'utf8');
}
function source(path: string) {
  return readFileSync(join(root, path), 'utf8');
}

describe('Customer Relationship migrations', () => {
  it('all five are present', () => {
    expect(careMigrations).toHaveLength(5);
  });
  it('never raise 40001 (conflicts are PT409)', () => {
    for (const name of careMigrations) {
      expect(readFileSync(join(migrationsDir, name), 'utf8'), name).not.toContain("'40001'");
    }
    const work = migration('202612190004_');
    expect(work).toContain("errcode = 'PT409', message = 'CARE_CALL_VERSION_CONFLICT'");
    expect(work).toContain("errcode = 'PT409', message = 'CUSTOMER_CARE_VERSION_CONFLICT'");
  });
  it('the new tables are reached only through RPCs', () => {
    expect(migration('202612190001_')).toContain(
      "execute format('revoke all on table public.%I from anon, authenticated', table_name);",
    );
  });
});

describe('Owner decisions (2026-12-16)', () => {
  it('a delivered car gets calls on day 1, 7 and 30, once each', () => {
    const calls = migration('202612190002_');
    expect(calls).toContain('create trigger delivery_cases_care_calls');
    expect(calls).toContain('on conflict (organization_id, occasion_key) do nothing');
    expect(migration('202612190001_')).toMatch(/day1_after[\s\S]*day7_after[\s\S]*day30_after/);
  });
  it('a low score or "not satisfied" opens a complaint', () => {
    const work = migration('202612190004_');
    expect(work).toContain("message = 'CARE_CALL_SCORE_REQUIRED'");
    expect(work).toContain("'FOLLOWUP_CALL'");
  });
  it('a complaint goes to the department and only its manager replies', () => {
    const work = migration('202612190004_');
    expect(work).toContain('create or replace function public.send_care_case_to_department');
    expect(work).toContain('create or replace function public.reply_care_case_department');
    expect(work).toContain("message = 'CARE_DEPARTMENT_HAS_NO_MANAGER'");
  });
  it('past the deadline the Manager is told; past twice it, the Sales Manager', () => {
    const calls = migration('202612190002_');
    expect(calls).toContain("'deadline_passed', 'Complaint past its deadline'");
    expect(calls).toMatch(/insert into public\.escalations[\s\S]*'customer_care_case'/);
    expect(calls).toContain('now() > sla_due_at + greatest(sla_due_at - created_at');
  });
  it('a case is resolved only when the customer is satisfied', () => {
    expect(migration('202612190004_')).toContain(
      "message = 'CUSTOMER_CARE_CUSTOMER_NOT_SATISFIED'",
    );
  });
  it('Customer Relationship owns the feedback request; Delivery only reads it', () => {
    expect(migration('202612190005_')).toContain("'customer_care.manage'");
    const delivery = source('src/features/delivery/delivery-feedback-workspace.tsx');
    expect(delivery).not.toContain('requestDeliveryFeedback');
    expect(delivery).not.toContain('captureDeliveryFeedback');
  });
  it('the old case screens are retired on the server too', () => {
    expect(migration('202612190005_')).toContain("message = 'USE_CUSTOMER_RELATIONSHIP_DESK'");
  });
  it("the team report is the Manager's; the Executive exports the rest", () => {
    expect(customerRelationshipReportKinds).toContain('CARE_TEAM');
    expect(customerRelationshipExecutiveReportKinds).not.toContain('CARE_TEAM');
    expect(customerRelationshipExecutiveReportKinds).toContain('CARE_CALLS');
  });
  it('the worker makes the calls and checks the deadlines', () => {
    const minute = source('backend/crates/crm-worker/src/tasks/minute.rs');
    expect(minute).toContain('care_calls');
    expect(minute).toContain('care_deadlines');
    expect(source('backend/crates/crm-worker/src/tasks/mod.rs')).toContain(
      'run_customer_relationship_calls',
    );
  });
});

describe('Web wiring', () => {
  it('both roles get the same six pages', () => {
    const pages = [
      'dashboard',
      'follow-ups',
      'customer-cases',
      'feedback',
      'reports',
      'my-performance',
    ];
    for (const role of ['customer-care', 'customer-relationship-executive'] as const) {
      expect(roleNavigation[role].items.map((item) => item.slug)).toEqual(pages);
    }
  });
  it('the route sends both roles to the desk', () => {
    const route = source('src/app/[role]/[[...slug]]/page.tsx');
    expect(route).toContain('customerRelationshipDeskSlugs');
    expect(route).toContain('customerRelationshipExecutiveReportKinds');
  });
  it('old links land on their tab', () => {
    expect(legacyTabbedPageHref('customer-care', 'complaints-escalations')).toBe(
      '/customer-care/customer-cases?view=PAST_DEADLINE',
    );
    expect(legacyTabbedPageHref('customer-relationship-executive', 'reviews')).toBe(
      '/customer-relationship-executive/feedback?view=REVIEWS',
    );
  });
  it('a notification or a push opens the case or call', () => {
    const id = '00000000-0000-4000-8000-000000000001';
    expect(notificationDetailHref('customer-care', 'customer_care_case', id)).toBe(
      `/customer-care/customer-cases?view=ALL&case=${id}`,
    );
    expect(notificationDetailHref('finance', 'customer_care_case', id)).toBe(
      `/finance/dashboard?complaint=${id}`,
    );
    expect(pushOpenHref('customer-relationship-executive', `care_call:${id}`)).toBe(
      `/customer-relationship-executive/follow-ups?view=ALL&call=${id}`,
    );
    const push = source('backend/crates/crm-worker/src/tasks/push.rs');
    expect(push).toContain('"customer_care_case"');
    expect(push).toContain('"care_call"');
  });
  it('department managers reply from any page; Customer 360 shows the card', () => {
    expect(source('src/components/shared/crm-shell.tsx')).toContain('<ComplaintReplyHost');
    expect(source('src/features/customers/customer-operational-cases.tsx')).toContain(
      '<CareStatusCard',
    );
  });
  it('the CRM records that a feedback link was shared; it does not send it', () => {
    const sheet = source('src/features/customer-relationship/care-call-sheet.tsx');
    expect(sheet).toContain('sendCareFeedbackLink');
    expect(sheet).not.toContain("'send-message'");
  });
  it('the old Customer Care screens are gone', () => {
    expect(() => source('src/features/customer-care/customer-care-workspace.tsx')).toThrow();
    expect(() =>
      source('src/features/customer-care/customer-relationship-dashboard.tsx'),
    ).toThrow();
  });
});

describe('NPS and root cause (product decision 2026-12-16)', () => {
  it('a complaint is resolved or closed only with its root cause', () => {
    const work = migration('202612190004_');
    expect(work).toContain("message = 'CARE_ROOT_CAUSE_REQUIRED'");
    expect(work).toContain('target_root_cause text default null');
    expect(migration('202612190001_')).toContain('add column if not exists root_cause text');
    const sheet = source('src/features/customer-relationship/care-case-sheet.tsx');
    expect(sheet).toContain('<RootCauseFields');
  });
  it('NPS is % scoring 9-10 less % scoring 0-6, on the dashboard, performance and CSI report', () => {
    const nps = 'count(*) filter (where score >= 9) - count(*) filter (where score <= 6)';
    expect(migration('202612190003_')).toContain(`'nps_month', (select round(100.0 * (${nps})`);
    expect(migration('202612190005_')).toContain("'promoters_9_10'");
    expect(source('src/features/customer-relationship/care-dashboard.tsx')).toContain(
      'Net Promoter Score',
    );
    expect(source('src/features/customer-relationship/care-performance.tsx')).toContain('npsLabel');
  });
});
