import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Product decisions 2026-11-30: a global vehicle catalog that Super Admin verifies (the
// publisher is never shown, only "Verified"); Google Business Profile posts; likes,
// comments and views on published social posts; browser push for every alert, with
// per-user mutes. The behaviour was exercised against the local database in rolled-back
// transactions and against fake providers in the Rust tests; these pin the contracts.

const read = (path: string) => readFileSync(path, 'utf8');
const catalog = read('backend/db/migrations/202611300002_vehicle_catalog.sql');
const catalogChecksum = read(
  'backend/db/migrations/202611300003_vehicle_catalog_upload_checksum.sql',
);
const catalogFunctions = read('backend/crates/functions/src/vehicle_catalog.rs');
const catalogUi = read('src/features/administration/vehicle-catalog-workspace.tsx');
const social = read('backend/db/migrations/202611300004_social_gbp_and_metrics.sql');
const socialAdapter = read('backend/crates/integrations/src/social.rs');
const marketingWorker = read('backend/crates/crm-worker/src/tasks/marketing.rs');
const push = read('backend/db/migrations/202611300005_web_push.sql');
const fcm = read('backend/crates/integrations/src/fcm.rs');
const pushWorker = read('backend/crates/crm-worker/src/tasks/push.rs');
const pushClient = read('src/features/notifications/web-push.ts');
const serviceWorker = read('public/firebase-messaging-sw.js');
const proxy = read('src/proxy.ts');

describe('global vehicle catalog', () => {
  it('hides the publisher from other dealerships', () => {
    expect(catalog).toContain("'dealership_name', case when include_owner then");
    expect(catalog).toContain(
      "'added_by_platform', include_owner and entry.organization_id is null",
    );
    expect(catalog).toContain("'review_note', case when include_owner then entry.review_note end");
    expect(catalog).toContain(
      "catalog_entry_json(p::public.vehicle_catalog_entries, platform or scope = 'MINE')",
    );
    expect(catalog).toContain('catalog_entry_json(entry, platform or own)');
    expect(catalogUi).not.toMatch(/Published by/i);
  });

  it('lets only Super Admin review, and refuses a stale or duplicate public listing', () => {
    expect(catalog).toContain("message = 'PLATFORM_ADMIN_REQUIRED'");
    expect(catalog).toContain("message = 'INVALID_CATALOG_REVIEW'");
    expect(catalog).toContain("message = 'CATALOG_ENTRY_NOT_UNDER_REVIEW'");
    expect(catalog).toContain("errcode = 'PT409', message = 'CATALOG_ENTRY_VERSION_CONFLICT'");
    expect(catalog).toContain("errcode = '23505', message = 'CATALOG_ENTRY_DUPLICATE_PUBLIC'");
    expect(catalog).not.toContain("'40001'");
  });

  it('makes dealership entries private by default and visible to others only once public and verified', () => {
    expect(catalog).toContain("visibility text not null default 'PRIVATE'");
    expect(catalog).toContain("case when platform then 'PUBLIC' else 'PRIVATE' end");
    expect(catalog).toContain(
      "where status = 'APPROVED' and visibility = 'PUBLIC' and deleted_at is null",
    );
    expect(catalog).toContain("message = 'CATALOG_VISIBILITY_NOT_CHANGEABLE'");
    expect(catalog).toContain("message = 'MASTER_DATA_MANAGE_PERMISSION_REQUIRED'");
  });

  it('uploads photos through signed URLs and checks them before recording', () => {
    expect(catalogFunctions).toContain('registry.register("catalog-image-presign"');
    expect(catalogFunctions).toContain('registry.register("catalog-image-finalize"');
    expect(catalogFunctions).toContain('registry.register("catalog-image-urls"');
    expect(catalogFunctions).toContain('(1..=MAX_BYTES).contains(&size_bytes)');
    expect(catalogChecksum).toContain('char_length(expected_checksum) = 44');
  });
});

describe('Google Business Profile posts', () => {
  it('needs a mapped location and fits the 1,500 character limit', () => {
    expect(social).toContain('app_private.social_post_gbp_location');
    expect(social).toContain("message = 'SOCIAL_GBP_LOCATION_NOT_MAPPED'");
    expect(social).toContain("message = 'SOCIAL_TEXT_TOO_LONG'");
    expect(socialAdapter).toContain('pub const GBP_SUMMARY_MAX: usize = 1500');
    expect(socialAdapter).toContain('SOCIAL_GBP_POST_REJECTED');
    expect(marketingWorker).toContain('if post.platform == "GOOGLE_BUSINESS_PROFILE" {');
  });
});

describe('social post engagement', () => {
  it('claims posts on a slowing schedule for 90 days and keeps only clean counts', () => {
    expect(social).toContain('claim_social_posts_for_metrics');
    expect(social).toContain("interval '90 days'");
    expect(social).toContain('for update of post_row skip locked');
    expect(social).toContain('case when jsonb_typeof(');
    expect(social).toMatch(
      /revoke all on function public\.claim_social_posts_for_metrics\(integer\)\s+from public, anon, authenticated/,
    );
  });

  it('reads counts only for posts the caller can see', () => {
    expect(social).toContain('get_social_post_metrics');
    expect(social).toContain("'marketing.view'");
  });

  it('maps provider failures to safe codes', () => {
    for (const code of [
      'SOCIAL_RECONNECT_REQUIRED',
      'SOCIAL_METRICS_PERMISSION_MISSING',
      'SOCIAL_POST_NOT_FOUND_AT_PROVIDER',
      'SOCIAL_PROVIDER_RATE_LIMITED',
    ])
      expect(socialAdapter).toContain(code);
    expect(marketingWorker).toContain('social_metrics');
  });
});

describe('browser push', () => {
  it('keeps device tokens and mutes behind RPCs only', () => {
    expect(push).toContain('revoke all on public.push_devices from public, anon, authenticated');
    expect(push).toContain(
      'revoke all on public.notification_mutes from public, anon, authenticated',
    );
    expect(push).toContain("message = 'INVALID_PUSH_TOKEN'");
    expect(push).toContain('offset 10');
  });

  it('pushes only new, unmuted alerts once, to active users', () => {
    expect(push).toContain('update public.notifications set push_attempted_at = created_at');
    expect(push).toContain("interval '15 minutes'");
    expect(push).toContain('for update skip locked');
    expect(push).toContain('from public.notification_mutes mute');
    expect(push).toContain('profile_row.active and profile_row.deleted_at is null');
    expect(push).toContain(
      'revoke all on function public.claim_push_notifications(integer) from public, anon, authenticated',
    );
  });

  it('drops only tokens FCM reports as unregistered and stays off without settings', () => {
    expect(fcm).toContain('"UNREGISTERED"');
    expect(fcm).toContain('status == 404 || unregistered');
    expect(fcm).toContain('optional("FIREBASE_PRIVATE_KEY")?');
    expect(pushWorker).toContain('return Ok(json!("skipped"))');
    expect(pushWorker).toContain('"target_reason": "UNREGISTERED"');
  });

  it('keeps the service-account key off the browser and links inside the CRM', () => {
    expect(pushClient).not.toMatch(/PRIVATE_KEY|CLIENT_EMAIL/);
    expect(pushClient).toContain('NEXT_PUBLIC_FIREBASE_VAPID_KEY');
    expect(serviceWorker).toContain('url.origin === self.location.origin');
    expect(proxy).toContain('pushOpenHref(context.role_key');
  });
});
