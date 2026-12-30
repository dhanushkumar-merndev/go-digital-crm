import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { roleNavigation } from '../../src/config/navigation';
import {
  platformAttentionHref,
  platformReportCatalog,
  platformReportKeys,
  reportCsv,
} from '../../src/features/platform/platform-contracts';
import type { PlatformReport } from '../../src/features/platform/platform-report-api';

const root = join(__dirname, '..', '..');
const migrationDir = join(root, 'backend', 'db', 'migrations');
const superAdminMigrations = readdirSync(migrationDir)
  .filter((name) => /^2026120700\d\d_super_admin_.*\.sql$/.test(name))
  .sort();

describe('Super Admin navigation (AGENTS.md 24.9)', () => {
  const slugs = roleNavigation['super-admin'].items.map((item) => item.slug);

  it.each([
    'dashboard',
    'dealerships',
    'onboarding-reviews',
    'business-owners',
    'plans-features',
    'modules-entitlements',
    'credits-usage',
    'integrations-providers',
    'support-tickets',
    'support-sessions',
    'platform-health',
    'users-access',
    'security',
    'audit-logs',
    'data-retention',
    'platform-settings',
    'reports',
  ])('lists %s', (slug) => {
    expect(slugs).toContain(slug);
  });

  it('routes every Super Admin slug the sidebar lists', () => {
    const page = readFileSync(
      join(root, 'src', 'app', '[role]', '[[...slug]]', 'page.tsx'),
      'utf8',
    );
    for (const slug of slugs.filter((slug) => slug !== 'dashboard' && slug !== 'calling')) {
      expect(page, slug).toContain(`slug[0] === '${slug}'`);
    }
  });
});

describe('platform dashboard attention links', () => {
  it.each([
    '/super-admin/dealerships?status=suspended',
    '/super-admin/onboarding-reviews?status=submitted',
    '/super-admin/support-sessions?status=pending',
    '/super-admin/integrations-providers',
    '/super-admin/credits-usage/c55ef8d7-eda8-434d-911b-7927d38ce6e3',
    '/super-admin/data-retention/c55ef8d7-eda8-434d-911b-7927d38ce6e3',
  ])('accepts %s', (href) => {
    expect(platformAttentionHref.test(href)).toBe(true);
  });

  it.each([
    'https://evil.example/super-admin/dealerships',
    '/super-admin/credits-usage/not-a-uuid',
    '/client-admin/users',
    '/super-admin/dealerships?status=ACTIVE;drop',
  ])('refuses %s', (href) => {
    expect(platformAttentionHref.test(href)).toBe(false);
  });
});

describe('platform reports', () => {
  it('describes every report type', () => {
    for (const key of platformReportKeys) expect(platformReportCatalog[key].label).toBeTruthy();
  });

  it('the server knows every report the page offers', () => {
    const sql = readFileSync(join(migrationDir, '202612070011_super_admin_reports.sql'), 'utf8');
    for (const key of platformReportKeys) expect(sql).toContain(`when '${key}' then`);
  });

  it('the CSV carries every row and escapes cells', () => {
    const report: PlatformReport = {
      report: 'tenant_usage',
      from: '2026-11-01',
      to: '2026-11-30',
      generated_at: '2026-12-07T10:00:00Z',
      columns: [
        { key: 'dealership', label: 'Dealership' },
        { key: 'leads', label: 'Leads' },
      ],
      chart: null,
      rows: Array.from({ length: 60 }, (_, index) => ({
        dealership: index === 0 ? 'Motors, "North"' : `Dealer ${index}`,
        leads: index,
      })),
    };
    const lines = reportCsv(report).trim().split('\r\n');
    expect(lines).toHaveLength(5 + 1 + 60);
    expect(lines[6]).toBe('"Motors, ""North""",0');
    expect(lines.at(-1)).toBe('Dealer 59,59');
  });
});

describe('Super Admin migrations', () => {
  it('exist', () => {
    expect(superAdminMigrations.length).toBeGreaterThanOrEqual(11);
  });

  // Every SECURITY DEFINER function checks who is calling before it reads or writes.
  const guards = [
    'require_platform_admin',
    'is_platform_admin',
    "auth.role() <> 'service_role'",
    'require_onboarding_owner',
    'require_platform_retention_actor',
    'assert_platform_seat_admin',
    'public.grant_platform_credits(',
    'support_window_open',
    'auth.uid()',
  ];

  // Readable by any signed-in user on purpose: only the support contact and review days.
  const publicByDesign = ['public.get_public_platform_settings'];

  it.each(superAdminMigrations)('%s: definer functions are guarded and pinned', (name) => {
    const sql = readFileSync(join(migrationDir, name), 'utf8');
    const functions = sql.split(/create or replace function /i).slice(1);
    for (const fn of functions) {
      const fnName = fn.slice(0, fn.indexOf('('));
      const bodyStart = fn.search(/\$(function|\$)/);
      const header = fn.slice(0, bodyStart > 0 ? bodyStart : 400).toLowerCase();
      if (!header.includes('security definer')) continue;
      expect(header, `${fnName} search_path`).toMatch(/set search_path (=|to) ''/);
      if (fnName.startsWith('public.') && !publicByDesign.includes(fnName))
        expect(
          guards.some((guard) => fn.slice(0, 5000).includes(guard)),
          `${fnName} guard`,
        ).toBe(true);
    }
  });

  it.each(superAdminMigrations)('%s: patches of live functions are idempotent', (name) => {
    const sql = readFileSync(join(migrationDir, name), 'utf8');
    for (const block of sql.split('do $patch$').slice(1)) {
      const body = block.slice(0, block.indexOf('$patch$'));
      expect(body, 'reads the live definition').toContain('pg_get_functiondef');
      expect(body, 'skips when already patched').toMatch(/then\s+return;/);
      expect(body, 'fails loudly when the anchor moved').toContain('anchor not found');
    }
  });

  it('never raises 40001 (it is retried until a timeout)', () => {
    for (const name of superAdminMigrations)
      expect(readFileSync(join(migrationDir, name), 'utf8'), name).not.toContain("'40001'");
  });
});

describe('crm-api platform functions', () => {
  const lib = readFileSync(join(root, 'backend', 'crates', 'functions', 'src', 'lib.rs'), 'utf8');

  it('registers platform-health and the platform admin handlers', () => {
    expect(lib).toContain('platform_health::register(&mut registry)');
    expect(lib).toContain('platform_admins::register(&mut registry)');
  });

  it('platform-health sends only fixed queries', () => {
    const source = readFileSync(
      join(root, 'backend', 'crates', 'functions', 'src', 'platform_health.rs'),
      'utf8',
    );
    expect(source).not.toMatch(/body\.get\("query"\)/);
    expect(source).toContain('require_super_admin');
  });
});

// Regression (2026-12-07): a Super Admin has no dealership, so the bootstrap returns null for
// tenant_status and support_controller. A non-nullable field failed the parse and sent every
// Super Admin page into a redirect loop between the dashboard and /access/unavailable.
describe('workspace bootstrap for a platform user', () => {
  const schema = readFileSync(join(root, 'src', 'lib', 'auth', 'workspace-bootstrap.ts'), 'utf8');

  it.each(['organization_id', 'tenant_status', 'support_controller', 'data_scope'])(
    '%s accepts null',
    (field) => {
      expect(schema).toMatch(new RegExp(`\\n  ${field}: z\\.[a-z]+\\(\\)[^\\n]*\\.nullable\\(\\)`));
    },
  );
});

// Regressions found by the 2026-12-07 browser run of the whole dealership lifecycle.
describe('lifecycle regressions', () => {
  const read = (...parts: string[]) => readFileSync(join(root, ...parts), 'utf8');

  it('spends a one-time invite token once, however often the screen mounts', () => {
    const acceptor = read('src', 'features', 'auth', 'invite-session-acceptor.tsx');
    expect(acceptor).toContain('exchangeInviteOnce(window.location.href)');
    expect(acceptor).toMatch(/const exchanges = new Map<string, Promise<void>>\(\)/);
  });

  it('accepts an administrator-issued reset link that returns the session in the fragment', () => {
    expect(read('src', 'app', 'reset-password', 'page.tsx')).toContain('<RecoveryFragmentSession');
    const fragment = read('src', 'features', 'auth', 'recovery-fragment-session.tsx');
    expect(fragment).toContain("fragment.get('access_token')");
    expect(fragment).toContain('setSession(');
  });

  it('enrols one MFA factor per screen and serialises enrolment on the server', () => {
    expect(read('src', 'features', 'auth', 'mfa-gate.tsx')).toContain('pendingEnrollment ??=');
    expect(read('backend', 'crates', 'auth', 'src', 'service.rs')).toContain(
      'select 1 from auth.users where id = $1 for update',
    );
  });

  it('parses audit history ids as numbers, not uuids', () => {
    expect(read('src', 'features', 'platform', 'business-owner-api.ts')).toMatch(
      /history: z\.array\(\s*z\.object\(\{\s*\/\/[^\n]*\n\s*id: z\.coerce\.number\(\)\.int\(\)/,
    );
  });

  it('reads plans through the guarded RPC, not a table the API does not expose', () => {
    expect(read('src', 'features', 'platform', 'dealership-api.ts')).not.toContain(
      ".from('subscription_plans')",
    );
  });

  it('maps a database refusal by its message as well as its code', () => {
    expect(read('src', 'features', 'platform', 'reason-dialog.tsx')).toContain(
      'for (const key of [candidate?.code, candidate?.message])',
    );
  });

  it('opens Data Retention with the dealership chosen when linked from it', () => {
    expect(read('src', 'features', 'platform', 'retention', 'retention-workspace.tsx')).toContain(
      'initialOrganizationId={requestTenantId}',
    );
    expect(
      read('backend', 'db', 'migrations', '202612070012_retention_tenant_option_by_id.sql'),
    ).toContain('organization_row.id::text = lower(normalized_search)');
  });
});
