import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// 2026-12-11: Meta ad account KPIs and funds. Database behaviour runs in
// tests/sql/meta-ads-insights.sql; Graph parsing in the integrations meta_ads unit tests.

const root = process.cwd();
const read = (path: string) => readFileSync(join(root, path), 'utf8');
function migration(prefix: string) {
  const dir = join(root, 'backend/db/migrations');
  const file = readdirSync(dir).find((name) => name.startsWith(prefix));
  if (!file) throw new Error(`migration ${prefix} missing`);
  return read(join('backend/db/migrations', file));
}

describe('Meta ad account KPIs', () => {
  const sql = migration('202612110001');

  it('keeps writes on the backend role and reads behind report.view or marketing.view', () => {
    for (const fn of [
      'save_meta_ads_integration_connection',
      'claim_due_meta_ad_accounts',
      'apply_meta_ad_insights',
      'record_meta_ads_sync_failure',
    ])
      expect(sql).toMatch(
        new RegExp(`grant execute on function public\\.${fn}\\([^)]*\\) to service_role`),
      );
    expect(sql).toContain(
      "app_private.has_permission(org, 'report.view') or app_private.has_permission(org, 'marketing.view')",
    );
    expect(sql).toContain(
      'grant execute on function public.get_ad_performance(date, date, text) to authenticated',
    );
  });

  it('syncs every 3 hours without duplicates and never stores secrets in plain config', () => {
    expect(sql).toContain("connection_row.last_sync_at < now() - interval '3 hours'");
    expect(sql).toContain('on conflict (organization_id, campaign_id, metric_date) do update');
    expect(sql).not.toMatch(/'access_token'/);
  });

  it('wires the connection, the worker job and the read-only card', () => {
    expect(read('backend/crates/functions/src/lib.rs')).toContain(
      'meta_ads::register(&mut registry);',
    );
    expect(read('backend/crates/crm-worker/src/tasks/minute.rs')).toContain(
      '("meta_ads", super::meta_ads::due(ctx).boxed()),',
    );
    expect(read('backend/crates/jobs/src/spec.rs')).toContain('..spec("meta-ads-sync")');
    const page = read('src/app/[role]/[[...slug]]/page.tsx');
    // Owners, GM and Sales Manager read the card; the Digital Marketing desk has its own Ads page
    // (Meta and Google, owner plan 2026-12-17).
    expect(page.match(/<AdPerformanceCard \/>/g)?.length).toBeGreaterThanOrEqual(2);
    expect(read('src/features/marketing/marketing-desk.tsx')).toContain('<AdsWorkspace');
    expect(read('src/features/integrations/integration-workspace.tsx')).toContain(
      "{ value: 'meta_ads', label: 'Meta Ads (ad account KPIs & funds)' }",
    );
  });

  it('can reuse the WhatsApp system user token without sending it to the browser', () => {
    const handler = read('backend/crates/functions/src/meta_ads.rs');
    expect(handler).toContain("provider_key = 'whatsapp_cloud' and status = 'CONNECTED'");
    expect(handler).toContain('"META_ADS_NO_WHATSAPP_TOKEN"');
    expect(read('src/features/integrations/integration-workspace-api.ts')).toContain(
      'reuse_whatsapp_token: input.reuseWhatsappToken && !input.accessToken,',
    );
  });
});
