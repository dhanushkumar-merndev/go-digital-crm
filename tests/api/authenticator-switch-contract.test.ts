import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(path, 'utf8');
const migration = read('backend/db/migrations/202612240006_authenticator_switch.sql');

// The behaviour itself is checked against the database in tests/sql/system-admin-operations.sql.
describe('authenticator code switch', () => {
  it('asks for the code when the setting is missing', () => {
    expect(migration).toMatch(/coalesce\(\(select s\.value <> 'false'::jsonb[\s\S]+?\), true\)/);
  });

  it('lets the mobile app follow the server instead of the account’s own authenticator', () => {
    expect(read('mobile/src/lib/mobile-link.ts')).not.toContain('getAuthenticatorAssuranceLevel');
    expect(read('mobile/app/link-mobile.tsx')).toContain('routeForCurrentSession()');
  });

  it('confirms before a Super Admin changes it', () => {
    const page = read('src/features/platform/platform-settings-workspace.tsx');
    expect(page).toContain('onCheckedChange={() => setConfirming(true)}');
  });
});
