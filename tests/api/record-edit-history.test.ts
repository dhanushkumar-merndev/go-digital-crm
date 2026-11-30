import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Owner decision 2026-11-25: lead and Customer 360 details are editable by Telecaller and
// Sales Consultant, and every edit keeps a history of who changed what. The behaviour is
// tested against Postgres in backend/crates/functions/tests/qa_checklist.rs; this keeps
// the screens wired to it.

const migration = readFileSync(
  'backend/db/migrations/202611250002_record_edit_history.sql',
  'utf8',
);
const history = readFileSync('src/components/domain/record-edit-history.tsx', 'utf8');
const leadDetail = readFileSync('src/features/leads/lead-detail-workspace.tsx', 'utf8');
const customer360 = readFileSync('src/features/customers/customer-360-workspace.tsx', 'utf8');

describe('record edit history', () => {
  it('records every editable lead and customer table, only for signed-in people', () => {
    for (const table of [
      'public.leads',
      'public.lead_requirements',
      'public.lead_company_profiles',
      'public.customers',
      'public.customer_contacts',
      'public.customer_addresses',
      'public.customer_vehicles',
      'public.custom_field_values',
    ]) {
      expect(migration).toContain(`on ${table}\n`);
    }
    expect(migration).toContain('if actor is null or org is null or resource is null then');
  });

  it('is never readable directly and only through the scoped reader', () => {
    expect(migration).toContain(
      'revoke all on table public.record_edit_history from public, anon, authenticated;',
    );
    expect(migration).toContain('app_private.can_access_customer(org, target_resource_id)');
    expect(migration).toContain('app_private.can_access_lead(target_resource_id)');
    expect(migration).toContain("values ('record_edit_history', 'DELETE', 15)");
  });

  it('shows an Edit history tab on lead detail and Customer 360', () => {
    expect(history).toContain("rpc('get_record_edit_history'");
    expect(history).toContain("refetchOnMount: 'always'");
    expect(leadDetail).toContain('<TabsTrigger value="edit-history">Edit history</TabsTrigger>');
    expect(leadDetail).toContain('<RecordEditHistory resourceType="LEAD"');
    expect(customer360).toContain('<TabsTrigger value="edit-history">Edit history</TabsTrigger>');
    expect(customer360).toContain('<RecordEditHistory resourceType="CUSTOMER"');
  });
});
