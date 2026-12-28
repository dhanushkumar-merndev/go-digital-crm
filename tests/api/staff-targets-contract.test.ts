import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const migration = readFileSync('backend/db/migrations/202612110003_staff_targets.sql', 'utf8');
const api = readFileSync('src/features/dashboards/staff-target-api.ts', 'utf8');
const workspace = readFileSync('src/features/dashboards/staff-target-workspace.tsx', 'utf8');
const page = readFileSync('src/app/[role]/[[...slug]]/page.tsx', 'utf8');
const paymentMigration = readFileSync(
  'backend/db/migrations/202612110004_booking_payment_reference_file.sql',
  'utf8',
);

const metrics = ['ENQUIRY', 'BOOKING', 'RETAIL', 'TEST_DRIVE', 'EXCHANGE', 'FINANCE', 'INSURANCE'];

describe('per-person monthly targets (owner, 2026-12-11)', () => {
  it('lets only Team Managers and Sales Managers set targets', () => {
    expect(migration).toContain("'target.assign'");
    expect(migration).toMatch(/role_key in \('team_manager', 'showroom_manager'\)/);
    expect(migration).toContain('STAFF_TARGET_ASSIGN_REQUIRED');
    expect(migration).toContain('STAFF_TARGET_USER_OUT_OF_SCOPE');
    expect(migration).toContain("'target.staff_set'");
    expect(migration).not.toContain("'40001'");
  });

  it('uses one metric list on the server and the web', () => {
    for (const metric of metrics) {
      expect(migration).toContain(`'${metric}'`);
      expect(api).toContain(`'${metric}'`);
    }
  });

  it('gives a Telecaller an Enquiry target only', () => {
    expect(migration).toContain('TELECALLER_TARGET_ENQUIRY_ONLY');
    expect(workspace).toContain("person.kind === 'TELECALLER' ? ['ENQUIRY'] : staffTargetMetrics");
  });

  it('counts Retail as a booking paid in full', () => {
    expect(migration).toMatch(/total_value/);
    expect(migration).toMatch(/max\([a-z_.]*received_at\)/);
  });

  it('shows the targets section on every role page that the report covers', () => {
    const mounts = page.match(/<StaffTargetsSection \/>/g) ?? [];
    // Client Admin, GM, SC/TC performance, Team Manager, Sales Manager.
    expect(mounts.length).toBe(5);
    // Business Owner: the Team tab of Showroom Performance.
    expect(readFileSync('src/features/owner/owner-showrooms.tsx', 'utf8')).toContain(
      '<StaffTargetsSection />',
    );
  });
});

describe('payment reference photo', () => {
  it('accepts only a picture or PDF uploaded to the same booking', () => {
    expect(paymentMigration).toContain("file_row.resource_type = ''booking''");
    expect(paymentMigration).toContain('file_row.resource_id = booking_row.id');
    expect(paymentMigration).toContain('PAYMENT_REFERENCE_FILE_INVALID');
    expect(paymentMigration).toContain('target_reference_file_id uuid DEFAULT NULL::uuid');
  });
});
