import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Manual QA 2026-11-26: My profile shows the user's own mobile number, read-only.

const patch = readFileSync(
  'backend/db/migrations/202611260005_workspace_bootstrap_phone.sql',
  'utf8',
);
const dialog = readFileSync('src/features/auth/profile-settings-dialog.tsx', 'utf8');

describe('My profile mobile number', () => {
  it('returns the caller’s own phone from the bootstrap by anchored patch', () => {
    expect(patch).toContain("pg_get_functiondef('public.get_workspace_bootstrap()'::regprocedure)");
    expect(patch).toContain("''phone'', profile_row.phone,");
    expect(patch).not.toMatch(/create or replace function/i);
  });

  it('shows it read-only and never sends it on save', () => {
    expect(dialog).toMatch(/id="profile-phone"[\s\S]{0,80}readOnly/);
    expect(dialog).not.toMatch(/saveMyProfile\(\{[^}]*phone/);
  });
});
