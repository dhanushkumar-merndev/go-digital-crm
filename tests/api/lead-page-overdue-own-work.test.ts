import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Product decision 2026-11-28: My Leads opens with the user's own overdue follow-ups on top.
// A lead a Telecaller handed to Sales is the consultant's work, so it sorts with the rest.
const migration = readFileSync(
  'backend/db/migrations/202611280003_lead_page_overdue_own_work.sql',
  'utf8',
);

describe('overdue-first lead order', () => {
  it('keeps handed-off leads out of the overdue block in the walk and on the page', () => {
    expect(migration).toContain(
      'and not (lead_row.id = any($9) and lead_row.assigned_user_id is distinct from $3)',
    );
    expect(migration).toContain(
      'or (lead_row.id = any($9) and lead_row.assigned_user_id is distinct from $3)',
    );
    expect(migration).toContain(
      'and not lead_row.is_handoff_read_only then 0 else 1 end as overdue_tier',
    );
  });

  it('patches the live function body instead of re-emitting an old copy', () => {
    expect(migration).toContain('pg_get_functiondef(signature)');
    expect(migration).toContain('anchor not found exactly once');
  });
});
