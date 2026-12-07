import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { roleNavigation } from '../../src/config/navigation';
import {
  adminReportKinds,
  reportKinds,
  reportLabel,
} from '../../src/features/reports/report-export-query';

const root = join(__dirname, '..', '..');
const source = (path: string) => readFileSync(join(root, path), 'utf8');
const migrationDir = join(root, 'backend', 'db', 'migrations');
const clientAdminSql = readdirSync(migrationDir)
  .filter((name) => /^2026120700(1[3-9]|20)_.*\.sql$/.test(name))
  .sort()
  .map((name) => source(join('backend', 'db', 'migrations', name)))
  .join('\n');
const route = source('src/app/[role]/[[...slug]]/page.tsx');

describe('Client Admin navigation (AGENTS.md 24.6)', () => {
  const slugs = roleNavigation['client-admin'].items.map((item) => item.slug);

  it.each([
    'dashboard',
    'branches',
    'teams',
    'users',
    'roles-permissions',
    'lead-assignment-settings',
    'crm-configuration',
    'custom-fields',
    'integrations',
    'modules-access',
    'targets-approval-rules',
    'ai-usage',
    'audit-logs',
    'reports',
    'support-maintenance',
  ])('lists %s', (slug) => {
    expect(slugs).toContain(slug);
  });

  it('routes the Client Admin pages to their own workspaces', () => {
    expect(route).toContain('<TenantAiUsageWorkspace spec={spec} />');
    expect(route).toContain('<TenantModuleEntitlementsWorkspace spec={spec} />');
    expect(route).toContain('<SupportSessionWorkspace spec={spec} role="client-admin" />');
    // AI & Usage is the Credits page, not the Business Owner's AI summary.
    expect(route).not.toMatch(
      /role === 'client-admin' && slug\[0\] === 'ai-usage'[^;]*OwnerAiBusinessSummaryWorkspace/,
    );
  });
});

describe('Client Admin database functions', () => {
  it.each([
    'tenant_user_access_target',
    'record_tenant_user_access_action',
    'tenant_user_reset_mfa',
    'tenant_user_revoke_sessions',
    'set_custom_role_archived',
    'update_custom_field_definition',
    'reorder_custom_fields',
    'move_custom_field_definition',
    'set_tenant_ai_feature',
    'get_tenant_ai_usage',
    'get_tenant_module_access',
    'set_role_module_access',
    'set_tenant_module_enabled',
    'get_tenant_audit_page',
    'get_tenant_audit_event',
  ])('%s is callable by signed-in users only', (name) => {
    expect(clientAdminSql).toMatch(new RegExp(`create or replace function public\\.${name}\\(`));
    expect(clientAdminSql).toMatch(
      new RegExp(`grant execute on function public\\.${name}\\([^)]*\\) to authenticated`),
    );
    expect(clientAdminSql).toMatch(
      new RegExp(`revoke all on function public\\.${name}\\([^)]*\\) from public, anon`),
    );
  });

  it('rebuilds the Users page function from its live definition, granted the same way', () => {
    expect(clientAdminSql).toContain("pg_get_functiondef(\n    'public.get_tenant_user_workspace(");
    expect(clientAdminSql).toContain(
      'grant execute on function public.get_tenant_user_workspace(integer,integer,text,text,uuid,uuid,text,text,uuid,text) to authenticated',
    );
  });

  it('keeps built-in role presets immutable', () => {
    expect(clientAdminSql).toContain("message = 'SYSTEM_ROLE_IMMUTABLE'");
    expect(clientAdminSql).toContain("message = 'SYSTEM_ROLE_PERMISSIONS_IMMUTABLE'");
    expect(clientAdminSql).toContain("message = 'ROLE_STILL_ASSIGNED'");
  });

  it('refuses AI spend for a feature the dealership turned off', () => {
    expect(clientAdminSql).toContain("message = 'AI_FEATURE_DISABLED'");
    for (const caller of ['reserve_ai_credits', 'consume_platform_ai_credits', 'consume_credits'])
      expect(clientAdminSql).toContain(caller);
  });

  it('never raises 40001 for a conflict', () => {
    expect(clientAdminSql).not.toContain("'40001'");
  });

  it('lets an authorised Client Admin decide a support request', () => {
    expect(clientAdminSql).toMatch(/role_key in \('business_owner', 'client_admin'\)/);
  });
});

describe('Client Admin web contracts', () => {
  it('reads the audit log through the scoped keyset RPC', () => {
    const api = source('src/features/administration/audit-log-api.ts');
    expect(api).toContain("rpc('get_tenant_audit_page'");
    expect(api).toContain("rpc('get_tenant_audit_event'");
    expect(api).not.toContain('get_audit_log_page');
    expect(api).toContain('export const auditPageSizes = [25, 50, 100] as const;');
    expect(api).toContain("export const auditResults = ['ALL', 'SUCCESS', 'FAILED'] as const;");
  });

  it('offers no, view and manage access per module', () => {
    expect(source('src/features/administration/tenant-module-entitlements-api.ts')).toContain(
      "export const moduleAccessLevels = ['NONE', 'VIEW', 'MANAGE'] as const;",
    );
  });

  it('reports AI usage over 7, 30 or 90 days', () => {
    expect(source('src/features/administration/tenant-ai-usage-api.ts')).toContain(
      'export const aiUsagePeriods = [7, 30, 90] as const;',
    );
  });

  it('gives administrators the administration reports, not a copy of sales', () => {
    expect(route).toContain('adminReportKinds');
    for (const kind of adminReportKinds)
      expect(reportKinds as readonly string[]).not.toContain(kind);
    expect(reportLabel('AUDIT_EXPORT')).toBe('Audit log export');
    expect(reportLabel('USER_ACTIVITY')).toBe('User Activity');
    for (const kind of adminReportKinds) expect(clientAdminSql).toContain(`'${kind}'`);
  });

  it('sends user access emails through the tenant-user-access function', () => {
    expect(source('src/features/administration/users/user-workspace-api.ts')).toContain(
      'tenant-user-access',
    );
    const lib = source('backend/crates/functions/src/lib.rs');
    expect(lib).toContain('tenant_user_access::register(&mut registry);');
  });
});
