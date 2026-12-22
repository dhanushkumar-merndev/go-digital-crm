import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { roleNavigation } from '../../src/config/navigation';
import { legacyTabbedPageHref } from '../../src/config/navigation/legacy-redirects';
import { notificationDetailHref, pushOpenHref } from '../../src/lib/navigation/record-links';
import {
  marketingDeskExecutiveReportKinds,
  marketingDeskReportKinds,
} from '../../src/features/reports/report-export-query';

// Digital Marketing desk (Digital Marketing Manager + Executive), built 2026-12-21 from the owner
// plan of 2026-12-17. The live flows run as the real demo users in
// tests/sql/digital-marketing-flows.sql (npm run test:marketing:sql) and on screen in
// tests/e2e/digital-marketing-flow.spec.mjs and digital-marketing-buttons.spec.mjs; these checks
// keep the owner decisions and the wiring in place.

const root = process.cwd();
const migrationsDir = join(root, 'backend/db/migrations');
const marketingMigrations = readdirSync(migrationsDir)
  .filter((name) => name.startsWith('20261221') && name.includes('marketing'))
  .sort();
function migration(prefix: string) {
  const file = marketingMigrations.find((name) => name.startsWith(prefix));
  if (!file) throw new Error(`migration ${prefix} missing`);
  return readFileSync(join(migrationsDir, file), 'utf8');
}
function source(path: string) {
  return readFileSync(join(root, path), 'utf8');
}

describe('Digital Marketing migrations', () => {
  it('all five are present', () => {
    expect(marketingMigrations).toHaveLength(5);
  });
  it('never raise 40001 (conflicts are PT409)', () => {
    for (const name of marketingMigrations) {
      expect(readFileSync(join(migrationsDir, name), 'utf8'), name).not.toContain("'40001'");
    }
    expect(migration('202612210003_')).toContain(
      "errcode = 'PT409', message = 'POST_GROUP_VERSION_CONFLICT'",
    );
  });
  it('the new tables are reached only through RPCs', () => {
    expect(migration('202612210001_')).toContain(
      "execute format('revoke all on table public.%I from anon, authenticated', table_name);",
    );
  });
  it('deployed functions are patched from their live text, never re-emitted', () => {
    const work = migration('202612210003_');
    expect(work).toContain("pg_get_functiondef('public.claim_due_bulk_messages(text,integer)'");
    expect(work).toContain('create_bulk_campaign audience anchor');
  });
});

describe('Owner decisions (2026-12-17)', () => {
  it('what the Executive publishes or sends waits for the Manager', () => {
    const work = migration('202612210003_');
    expect(work).toContain("then 'PUBLISH_REQUESTED' else 'PENDING_APPROVAL' end;");
    expect(work).toContain(
      "case when app_private.is_marketing_lead(current_organization_id) then 'QUEUED' else 'PENDING_APPROVAL' end,",
    );
    expect(work).toContain("message = 'MARKETING_LEAD_REQUIRED'");
  });
  it('bulk sends go HOT first and never to DORMANT (AGENTS §9.7)', () => {
    const work = migration('202612210003_');
    expect(work).toContain("set status = 'CANCELLED', safe_error_code = 'LEAD_IS_DORMANT'");
    expect(work).toContain(
      'order by app_private.customer_marketing_rank(recipient_row.customer_id)',
    );
    expect(work).toContain("and dormant_row.temperature::text = 'DORMANT')");
  });
  it('a campaign with nothing left to try closes, even when its last messages failed', () => {
    expect(migration('202612210003_')).toContain(
      'Nothing left to try (sent, failed for good or skipped): the campaign is finished.',
    );
  });
  it('the bulk audience resolves the caller’s branches once', () => {
    expect(migration('202612210003_')).toContain(
      'branch_scope := app_private.marketing_branch_scope(current_organization_id, null);',
    );
  });
  it('Google Ads metrics come from the API, and nothing is called without an API version', () => {
    expect(migration('202612210004_')).toContain('apply_google_ads_metrics');
    const worker = source('backend/crates/crm-worker/src/tasks/google_ads.rs');
    expect(worker).toContain('GOOGLE_ADS_API_VERSION_MISSING');
    expect(source('backend/crates/integrations/src/google_ads.rs')).toContain('searchStream');
  });
  it('a quiet source alerts the desk, checked hourly by the worker', () => {
    expect(migration('202612210004_')).toContain('run_marketing_source_alerts');
    expect(source('backend/crates/crm-worker/src/tasks/minute.rs')).toContain('marketing_alerts');
  });
  it('AI captions cost one Credit, through the ai-caption function', () => {
    expect(source('backend/crates/functions/src/ai_features.rs')).toContain(
      'registry.register("ai-caption"',
    );
  });
  it('the Approvals report is the Manager’s only', () => {
    expect(marketingDeskReportKinds).toContain('MKT_APPROVALS');
    expect(marketingDeskExecutiveReportKinds).not.toContain('MKT_APPROVALS');
    expect(marketingDeskExecutiveReportKinds).toContain('MKT_LEADS_BY_DAY');
  });
});

describe('UI and flow pass (owner review 2026-12-17)', () => {
  it('lists carry the picture, so nobody approves blind', () => {
    const ui = migration('202612210005_');
    expect(ui).toContain("'picture_file_id', app_private.post_group_picture(");
    expect(source('src/features/marketing/marketing-approvals.tsx')).toContain('<PostPicture');
    expect(source('src/features/marketing/post-composer.tsx')).toContain('<AssetPicker');
  });
  it('a bulk send shows "About N people" from the query that creates it', () => {
    const ui = migration('202612210005_');
    expect(ui).toContain('create or replace function public.count_bulk_audience(');
    expect(ui).toContain(
      'from app_private.bulk_audience(current_organization_id, normalized_channel',
    );
    expect(source('src/features/marketing/bulk-campaign-workspace.tsx')).toContain(
      'About ${whole(people)} people',
    );
  });
  it('a one-branch person’s send keeps their showroom', () => {
    expect(migration('202612210005_')).toContain("message = 'BULK_CAMPAIGN_BRANCH_REQUIRED'");
  });
  it('Review Results only reads; the AI image guidance is the Manager’s', () => {
    const ui = migration('202612210005_');
    expect(ui).toContain('create or replace function public.get_review_results(');
    expect(source('src/features/marketing/review-results.tsx')).not.toContain(
      'create_marketing_review_request',
    );
    expect(ui).toContain('save_ai_image_prompt_settings anchor not found once');
  });
});

describe('Web wiring', () => {
  it('both roles get the same fourteen pages; Settings is the Manager’s only', () => {
    const pages = [
      'dashboard',
      'lead-analytics',
      'ads',
      'content-planner',
      'approvals',
      'comments',
      'ai-studio',
      'asset-library',
      'bulk-campaigns',
      'drip-campaigns',
      'automations',
      'reviews',
      'reports',
      'my-performance',
    ];
    expect(roleNavigation['digital-marketing-executive'].items.map((item) => item.slug)).toEqual(
      pages,
    );
    expect(roleNavigation['digital-marketing'].items.map((item) => item.slug)).toEqual([
      ...pages,
      'settings',
    ]);
    expect(
      roleNavigation['digital-marketing'].items.find((item) => item.slug === 'reviews')?.title,
    ).toBe('Review Results');
    expect(
      roleNavigation['digital-marketing'].items.find((item) => item.slug === 'lead-analytics')
        ?.title,
    ).toBe('Leads');
  });
  it('the Executive has its own route, not the Manager’s', () => {
    expect(migration('202612210001_')).toContain(
      "when 'digital_marketing_executive' then 'digital-marketing-executive'",
    );
    expect(source('src/app/[role]/[[...slug]]/page.tsx')).toContain('<MarketingDesk');
  });
  it('the old marketing links open the new pages', () => {
    expect(legacyTabbedPageHref('digital-marketing', 'social-posts')).toBe(
      '/digital-marketing/content-planner',
    );
    expect(legacyTabbedPageHref('digital-marketing-executive', 'campaigns')).toBe(
      '/digital-marketing-executive/ads',
    );
    expect(legacyTabbedPageHref('digital-marketing', 'ai-content-image')).toBe(
      '/digital-marketing/ai-studio',
    );
    expect(legacyTabbedPageHref('digital-marketing', 'lead-sources')).toBe(
      '/digital-marketing/lead-analytics?tab=ALERTS',
    );
    expect(legacyTabbedPageHref('digital-marketing', 'content-planner')).toBeNull();
  });
  it('a notification or a push opens the record on the desk', () => {
    const id = '00000000-0000-4000-8000-000000000001';
    expect(notificationDetailHref('digital-marketing', 'social_post_group', id)).toBe(
      `/digital-marketing/content-planner?group=${id}`,
    );
    expect(pushOpenHref('digital-marketing-executive', `marketing_source_alert:${id}`)).toBe(
      '/digital-marketing-executive/lead-analytics?tab=ALERTS',
    );
    expect(notificationDetailHref('digital-marketing', 'social_comment', id)).toBe(
      `/digital-marketing/comments?comment=${id}`,
    );
    expect(pushOpenHref('digital-marketing-executive', `social_comment:${id}`)).toBe(
      `/digital-marketing-executive/comments?comment=${id}`,
    );
    expect(source('backend/crates/crm-worker/src/tasks/push.rs')).toContain('"social_comment"');
    expect(notificationDetailHref('telecaller', 'marketing_approval', id)).toBeNull();
    expect(source('backend/crates/crm-worker/src/tasks/push.rs')).toContain('"social_post_group"');
  });
});

// Owner plan of 2026-12-22: comments with AI replies, the fuller Ads sheet, call cost by role.
describe('Comments, ad detail and call charges', () => {
  const later = (name: string) => source(`backend/db/migrations/${name}`);
  it('a negative comment is never answered without a person', () => {
    const sql = later('202612230013_social_comments.sql');
    expect(sql).toContain('NEGATIVE_REPLY_NEEDS_A_PERSON');
    expect(sql).not.toContain("'40001'");
    expect(source('src/features/marketing/comment-rules.tsx')).toContain(
      "value !== 'AUTO' || rule.sentiment !== 'NEGATIVE'",
    );
  });
  it('an AI reply is checked before it goes out and local stacks read no real account', () => {
    expect(source('backend/crates/integrations/src/social_comments.rs')).toContain(
      'fn checked_reply',
    );
    expect(source('infra/compose/compose.local.yml')).toContain(
      'SOCIAL_COMMENTS: ${SOCIAL_COMMENTS:-off}',
    );
  });
  it('every reason a reply can fail has words, not a code', () => {
    const api = source('src/features/marketing/social-comments-api.ts');
    for (const code of [
      'SOCIAL_REPLY_UNKNOWN',
      'SOCIAL_REPLY_PERMISSION_MISSING',
      'SOCIAL_RECONNECT_REQUIRED',
      'SOCIAL_COMMENT_GONE',
      'INSUFFICIENT_CREDITS',
      'AI_DAILY_LIMIT',
    ])
      expect(api).toContain(`case '${code}'`);
  });
  it('the server, not the page, hides what a call cost', () => {
    const bridge = source('backend/crates/functions/src/voice_bridge.rs');
    for (const level of ['Hidden', 'Charged', 'Full']) expect(bridge).toContain(level);
    expect(later('202612230011_ai_call_charges_by_role.sql')).toContain('can_see_call_charges');
    const detail = later('202612230015_ai_call_detail.sql');
    expect(detail).toContain("'caller_rating_reason'");
    expect(detail).not.toMatch(/cost_|charge_|paise|'cost|'charge/);
  });
});
