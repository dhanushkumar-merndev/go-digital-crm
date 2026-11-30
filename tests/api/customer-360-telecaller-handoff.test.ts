import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Manual QA 2026-11-26: a Telecaller could read the lead they handed to Sales on the lead page
// but its Customer 360 said "No visible lead". Both pages must use the same handoff rule.

const patch = readFileSync(
  'backend/db/migrations/202611260003_customer_360_telecaller_handoff_leads.sql',
  'utf8',
);

describe('Customer 360 for a Telecaller handoff', () => {
  it('patches the deployed body by anchor and requires both lead queries', () => {
    expect(patch).toContain(
      "pg_get_functiondef(\n    'app_private.get_customer_360_legacy_20260824(uuid)'::regprocedure)",
    );
    expect(patch).toContain('<> 2 then');
    expect(patch).not.toMatch(/create or replace function/i);
  });

  it('accepts the same rule as the lead page, alongside the normal record scope', () => {
    expect(patch).toContain('app_private.can_access_record(');
    expect(patch).toContain(
      'or app_private.is_telecaller_handoff_viewer(\n            lead_row.organization_id, lead_row.id, auth.uid()',
    );
  });
});
