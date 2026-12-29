import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';
import { readRpc } from '@/lib/supabase/read-rpc';

// The Digital Marketing desk (owner plan 2026-12-17, docs/digital-marketing/README.md). The
// Executive writes posts and campaigns; the Manager approves before anything is published or
// sent. Everything here is read and written through the desk's RPCs (migrations 202612210001–4):
// numbers are counted in SQL for the caller's branches, never in the browser.

const count = z.coerce.number().int().nonnegative();
const nullableNumber = z.coerce.number().nullable();
const nullableString = z.string().nullable();
const id = z.string().min(1);
const version = z.coerce.number().int().nonnegative();

// ------------------------------------------------------------------ labels
export const platforms = [
  'FACEBOOK',
  'INSTAGRAM',
  'LINKEDIN',
  'X',
  'YOUTUBE',
  'GOOGLE_BUSINESS_PROFILE',
] as const;
export type Platform = (typeof platforms)[number];
export const platformLabels: Record<string, string> = {
  FACEBOOK: 'Facebook',
  INSTAGRAM: 'Instagram',
  LINKEDIN: 'LinkedIn',
  X: 'X',
  YOUTUBE: 'YouTube',
  GOOGLE_BUSINESS_PROFILE: 'Google Business',
  OTHER: 'Other',
};

/** What a post group, a bulk campaign or a drip shows as on the calendar and in lists. */
export const planStatusLabels: Record<string, string> = {
  DRAFT: 'Draft',
  PENDING_APPROVAL: 'Waiting for approval',
  APPROVED: 'Approved',
  SCHEDULED: 'Scheduled',
  PUBLISHING: 'Publishing',
  PUBLISHED: 'Published',
  PARTLY_PUBLISHED: 'Partly published',
  FAILED: 'Failed',
  REJECTED: 'Not approved',
  CANCELLED: 'Cancelled',
  QUEUED: 'Approved to send',
  RUNNING: 'Sending',
  COMPLETED: 'Finished',
  ACTIVE: 'Active',
  PAUSED: 'Paused',
  ARCHIVED: 'Archived',
  PUBLISH_REQUESTED: 'Scheduled',
};
export type BadgeTone =
  'secondary' | 'warning' | 'info' | 'success' | 'destructive' | 'violet' | 'teal' | 'orange';
export function planStatusTone(status: string): BadgeTone {
  switch (status) {
    case 'PENDING_APPROVAL':
      return 'warning';
    case 'APPROVED':
    case 'SCHEDULED':
    case 'PUBLISH_REQUESTED':
    case 'QUEUED':
      return 'info';
    case 'PUBLISHING':
    case 'RUNNING':
      return 'violet';
    case 'PUBLISHED':
    case 'COMPLETED':
    case 'ACTIVE':
      return 'success';
    case 'PARTLY_PUBLISHED':
      return 'orange';
    case 'FAILED':
    case 'REJECTED':
      return 'destructive';
    default:
      return 'secondary';
  }
}

export const approvalKindLabels: Record<string, string> = {
  POST_GROUP: 'Post',
  BULK_CAMPAIGN: 'Bulk send',
  DRIP_CAMPAIGN: 'Drip campaign',
  AUTOMATION: 'Automation',
};

/** Stable codes from the desk's RPCs, in words a marketer can act on. */
const errorText: Record<string, string> = {
  BRAND_IMAGE_TYPE: 'Use a PNG, JPEG or WebP picture.',
  BRAND_IMAGE_TOO_LARGE: 'The picture can be up to 10 MB.',
  BRAND_PDF_TOO_LARGE: 'The guideline PDF can be up to 20 MB.',
  ASSET_STORAGE_UNREACHABLE:
    'The file could not reach file storage. Check your connection and try again; if it keeps failing, tell your admin.',
  ASSET_UPLOAD_FAILED:
    'The file could not be uploaded. Try again; if it keeps failing, tell your admin.',
  BRAND_KIT_CHANGED: 'The brand kit was changed somewhere else. It has been reloaded; try again.',
  BRAND_LOGO_NOT_FOUND: 'That logo file was not found. Upload it again.',
  BRAND_KIT_INVALID: 'Check the colour and the length of the footer words.',
  BRAND_FOOTER_EMPTY: 'Write a name, phone or address for the footer, or switch it off.',
  BRAND_GUIDE_FILE_NOT_FOUND: 'Upload the guideline as a PDF.',
  BRAND_SAMPLE_NOT_FOUND: 'A sample poster was not found. Upload it again.',
  BRAND_GUIDE_AI_NOT_CONNECTED:
    'Ask your admin to connect OpenRouter or Google AI with a text model. No Credits charged.',
  BRAND_GUIDE_ALREADY_READING: 'A guideline is already being read. Wait for it to finish.',
  BRAND_GUIDE_NOT_READY: 'This reading was already used or closed. The page has been refreshed.',
  BRAND_GUIDANCE_EMPTY: 'Write how pictures should look before using it.',
  MARKETING_LEAD_REQUIRED: 'Only the Digital Marketing Manager can do this.',
  MARKETING_PERMISSION_REQUIRED: 'Your role cannot use the Digital Marketing desk.',
  POST_GROUP_VERSION_CONFLICT:
    'Someone changed this post just now. It has been reloaded; try again.',
  POST_GROUP_NOT_YOURS: 'Only the person who wrote this post, or the Manager, can change it.',
  POST_GROUP_ALREADY_PUBLISHED: 'This post has already gone out and cannot be changed.',
  POST_GROUP_NOT_RESCHEDULABLE: 'A published, rejected or cancelled post cannot be moved.',
  INVALID_POST_GROUP: 'Give the post a title, pick one to six platforms and a time from now on.',
  INVALID_POST_GROUP_PLATFORM: 'Each platform needs its own text (up to 5,000 characters).',
  INVALID_POST_SCHEDULE: 'Pick a time from now on.',
  SOCIAL_CONNECTION_NOT_AVAILABLE:
    'Pick the account to post from for every platform. If none is listed, ask your admin to connect it.',
  SOCIAL_IMAGE_REQUIRED: 'Instagram needs a picture. Choose one from the Asset Library.',
  SOCIAL_VIDEO_REQUIRED: 'YouTube needs a video. Choose one from the Asset Library.',
  SOCIAL_VIDEO_NOT_SUPPORTED: 'Only YouTube takes a video here; choose a picture for the others.',
  SOCIAL_TEXT_TOO_LONG:
    'The text is too long for one of the platforms (X: 280, Google Business: 1,500).',
  SOCIAL_GBP_LOCATION_NOT_MAPPED:
    'This branch has no Google Business location mapped. Ask your admin to map it.',
  SOCIAL_POST_BRANCH_SCOPE_DENIED: 'You cannot post for that branch.',
  SOCIAL_POST_ORGANIZATION_SCOPE_DENIED:
    'Pick your branch; posting for every branch needs a wider role.',
  MARKETING_APPROVAL_ALREADY_DECIDED: 'This was already decided. The list has been reloaded.',
  MARKETING_DECISION_INVALID: 'Say why it is not approved (at least 3 characters).',
  MARKETING_APPROVAL_NOT_YOURS: 'Only the person who asked, or the Manager, can take this back.',
  BULK_CAMPAIGN_NOT_WAITING: 'This send is no longer waiting for approval.',
  BULK_CAMPAIGN_ALREADY_SENDING: 'Messages are already going out; the time cannot be changed.',
  BULK_CAMPAIGN_VERSION_CONFLICT: 'Someone changed this send just now. It has been reloaded.',
  INVALID_BULK_SCHEDULE: 'Pick a send time from now on.',
  MARKETING_SETTINGS_VERSION_CONFLICT: 'Settings were changed just now. They have been reloaded.',
  INVALID_MARKETING_SETTINGS:
    'Quiet hours must be 6 to 168, the daily minimum 0.5 to 1,000 and reminders 1 to 72 hours.',
  INVALID_MARKETING_OCCASION: 'Give the date a name (2 to 120 characters) and a day.',
  MARKETING_OCCASION_VERSION_CONFLICT: 'This date was changed just now. It has been reloaded.',
  INSUFFICIENT_CREDITS: 'Your dealership has no Credits left. Ask your admin to add some.',
  AI_FEATURE_DISABLED: 'Your dealership has turned this AI off.',
  AI_NOT_CONFIGURED: 'AI is not set up on this server. No Credits were used.',
  CAPTION_FAILED: 'AI could not write this just now. No Credit was used.',
  SOCIAL_COMMENT_VERSION_CONFLICT:
    'This comment was changed or answered just now. It has been reloaded; look again.',
  SOCIAL_COMMENT_NOT_FOUND: 'This comment could not be found for your showrooms.',
  INVALID_SOCIAL_REPLY: 'Write a reply of up to 2,000 characters (1,000 on Instagram).',
  SOCIAL_RULE_VERSION_CONFLICT: 'This rule was changed just now. It has been reloaded; try again.',
  NEGATIVE_REPLY_NEEDS_A_PERSON: 'Negative comments are always answered by a person.',
  INVALID_SOCIAL_REPLY_RULE: 'Say how to reply in 5 to 1,000 characters.',
  INVALID_KEYWORD_RULE:
    'Give the rule a name, at least one keyword of 2 letters or more, a message, and a post if you chose posts.',
  AD_CONNECTION_NOT_FOUND: 'That ad account is no longer connected.',
};

export function marketingErrorText(error: unknown) {
  const raw = error as { message?: string; code?: string; error?: { code?: string } } | null;
  const code = raw?.error?.code ?? raw?.message ?? raw?.code ?? '';
  for (const [key, text] of Object.entries(errorText)) if (code.includes(key)) return text;
  return 'It could not be saved. Try again; if it keeps failing, note the time and tell your admin.';
}

export function isMarketingConflict(error: unknown) {
  const raw = error as { code?: string; message?: string } | null;
  return raw?.code === 'PT409' || /CONFLICT|ALREADY_DECIDED/.test(raw?.message ?? '');
}

async function call<T>(name: string, args: Record<string, unknown>, schema: z.ZodType<T>) {
  const { data, error } = await createClient().rpc(name, args);
  if (error) throw error;
  return schema.parse(data);
}

async function read<T>(
  name: string,
  args: Record<string, unknown>,
  schema: z.ZodType<T>,
  signal?: AbortSignal,
) {
  return schema.parse(await readRpc(createClient().rpc(name, args), signal));
}

// ------------------------------------------------------------------ dashboard
const leadsByDaySchema = z.object({
  dates: z
    .array(z.string())
    .nullable()
    .transform((value) => value ?? []),
  series: z.array(z.object({ source: z.string(), values: z.array(count) })),
});
const namedValue = z.object({
  name: z.string(),
  value: z.coerce.number(),
  secondary: z.coerce.number().nullable().optional(),
});

const dashboardSchema = z.object({
  is_lead: z.boolean(),
  viewer_id: id,
  kpis: z.object({
    leads_today: count,
    leads_yesterday: count,
    leads_month: count,
    ad_spend_month: nullableNumber,
    cost_per_lead: nullableNumber,
    bookings_month: count,
    posts_this_week: count,
    scheduled_this_week: count,
    approvals_waiting: count,
    quiet_sources: count,
    my_drafts: count,
    my_waiting: count,
    sent_back: count,
    my_next_7_days: count,
  }),
  attention: z.array(
    z.object({
      kind: z.enum(['APPROVAL', 'QUIET_SOURCE', 'FAILED_POST', 'REJECTED', 'COMMENT']),
      id,
      resource_kind: z.string().optional(),
      resource_id: z.string().nullable().optional(),
      title: z.string(),
      when: z.string(),
      label: z.string(),
      picture_file_id: nullableString.optional(),
    }),
  ),
  leads_by_day: leadsByDaySchema,
  source_share: z.array(namedValue),
  source_share_30d: z.array(namedValue),
  spend_vs_leads: z.array(namedValue),
});
export type MarketingDashboard = z.infer<typeof dashboardSchema>;

export function fetchMarketingDashboard(signal?: AbortSignal) {
  return read('get_marketing_dashboard', {}, dashboardSchema, signal);
}

// ------------------------------------------------------------------ lead analytics
// The Leads page (owner review 2026-12-21): Sources first, Connections last. The values stay the
// RPC's tab names; only the labels and order are the page's.
export const analyticsTabs = ['QUALITY', 'BY_DAY', 'BRANCH_MODEL', 'RESPONSE', 'ALERTS'] as const;
export type AnalyticsTab = (typeof analyticsTabs)[number];
export const analyticsTabLabels: Record<AnalyticsTab, string> = {
  QUALITY: 'Sources',
  BY_DAY: 'Trend',
  BRANCH_MODEL: 'Showrooms & cars',
  RESPONSE: 'Response speed',
  ALERTS: 'Connections',
};

const byDaySchema = z.object({
  tab: z.literal('BY_DAY'),
  totals: z.object({
    today: count,
    yesterday: count,
    this_week: count,
    this_month: count,
    period: count,
    previous: count,
  }),
  sources: z.array(
    z.object({
      source: z.string(),
      today: count,
      yesterday: count,
      this_week: count,
      this_month: count,
      period: count,
      previous: count,
      change_pct: nullableNumber,
    }),
  ),
  dates: z
    .array(z.string())
    .nullable()
    .transform((value) => value ?? []),
  series: z.array(z.object({ source: z.string(), values: z.array(count) })),
  campaigns: z.array(
    z.object({
      source: z.string(),
      campaign: z.string(),
      leads: count,
      qualified: count,
      bookings: count,
    }),
  ),
});
const qualitySchema = z.object({
  tab: z.literal('QUALITY'),
  sources: z.array(
    z.object({
      source: z.string(),
      leads: count,
      contacted: count,
      qualified: count,
      test_drives: count,
      quotations: count,
      bookings: count,
      retailed: count.optional(),
      lost: count,
      conversion: nullableNumber,
      duplicates_pct: nullableNumber,
      spend: nullableNumber,
      cost_per_lead: nullableNumber,
      cost_per_booking: nullableNumber,
      lost_reasons: z.array(z.object({ reason: z.string(), count })),
    }),
  ),
  funnel: z.array(z.object({ name: z.string(), value: count })),
});
const branchModelSchema = z.object({
  tab: z.literal('BRANCH_MODEL'),
  by_branch: z.array(
    z.object({ branch: z.string(), source: z.string(), leads: count, bookings: count }),
  ),
  branch_chart: z.array(namedValue),
  by_model: z.array(
    z.object({ model: z.string(), source: z.string(), leads: count, bookings: count }),
  ),
  model_chart: z.array(namedValue),
});
const responseSchema = z.object({
  tab: z.literal('RESPONSE'),
  sources: z.array(
    z.object({
      source: z.string(),
      leads: count,
      contacted: count,
      not_contacted: count,
      median_minutes: nullableNumber,
      average_minutes: nullableNumber,
      within_sla_pct: nullableNumber,
      sla_breaches: count,
    }),
  ),
  hours: z.array(z.string()),
  hour_series: z.array(z.object({ source: z.string(), values: z.array(count) })),
});
const alertsSchema = z.object({
  tab: z.literal('ALERTS'),
  open: z.array(
    z.object({
      id,
      source: z.string(),
      branch: nullableString,
      alert_date: z.string(),
      last_lead_at: nullableString,
      average_daily: z.coerce.number(),
      quiet_hours: count,
    }),
  ),
  history: z.array(
    z.object({
      id,
      source: z.string(),
      branch: nullableString,
      alert_date: z.string(),
      resolved_at: nullableString,
      average_daily: z.coerce.number(),
    }),
  ),
  connections: z.array(
    z.object({
      id,
      provider: z.string(),
      name: nullableString,
      status: z.string(),
      last_sync_at: nullableString,
      last_error_code: nullableString,
      last_lead_at: nullableString,
    }),
  ),
});
const analyticsSchema = z.discriminatedUnion('tab', [
  byDaySchema,
  qualitySchema,
  branchModelSchema,
  responseSchema,
  alertsSchema,
]);
export type LeadAnalytics = z.infer<typeof analyticsSchema>;
export type LeadAnalyticsByDay = z.infer<typeof byDaySchema>;
export type LeadAnalyticsQuality = z.infer<typeof qualitySchema>;
export type LeadAnalyticsBranchModel = z.infer<typeof branchModelSchema>;
export type LeadAnalyticsResponse = z.infer<typeof responseSchema>;
export type LeadAnalyticsAlerts = z.infer<typeof alertsSchema>;

export function fetchLeadAnalytics(
  input: { tab: AnalyticsTab; from: string; to: string; sources?: string[] },
  signal?: AbortSignal,
) {
  return read(
    'get_lead_analytics',
    {
      target_tab: input.tab,
      target_from: input.from,
      target_to: input.to,
      target_branch_id: null,
      target_sources: input.sources?.length ? input.sources : null,
    },
    analyticsSchema,
    signal,
  );
}

// ------------------------------------------------------------------ ads
export const adPlatforms = ['ALL', 'META', 'GOOGLE_ADS'] as const;
export type AdPlatform = (typeof adPlatforms)[number];
export const adPlatformLabels: Record<AdPlatform, string> = {
  ALL: 'All',
  META: 'Meta',
  GOOGLE_ADS: 'Google',
};
const adCampaignSchema = z.object({
  id,
  name: z.string(),
  platform: z.string(),
  status: z.string(),
  branch: nullableString,
  currency: z.string(),
  budget: nullableNumber,
  starts_on: nullableString,
  ends_on: nullableString,
  spend: nullableNumber,
  impressions: nullableNumber,
  clicks: nullableNumber,
  ctr: nullableNumber,
  cpc: nullableNumber,
  provider_leads: nullableNumber,
  conversions: nullableNumber,
  reach: nullableNumber,
  crm_leads: count,
  qualified: count,
  bookings: count,
  cost_per_lead: nullableNumber,
  cost_per_booking: nullableNumber,
  budget_used_pct: nullableNumber,
  last_metric_date: nullableString,
});
export type AdCampaign = z.infer<typeof adCampaignSchema>;
const adsSchema = z.object({
  is_lead: z.boolean(),
  kpis: z.object({
    spend: nullableNumber,
    impressions: nullableNumber,
    clicks: nullableNumber,
    ctr: nullableNumber,
    cpc: nullableNumber,
    crm_leads: count,
    provider_leads: nullableNumber,
    bookings: count,
    cost_per_lead: nullableNumber,
    cost_per_booking: nullableNumber,
    active_campaigns: count,
    total_campaigns: count,
    reach: nullableNumber,
    results: nullableNumber,
    cpm: nullableNumber,
    cost_per_result: nullableNumber,
  }),
  campaigns: z.array(adCampaignSchema),
  dates: z
    .array(z.string())
    .nullable()
    .transform((value) => value ?? []),
  daily: z.object({
    spend: z
      .array(nullableNumber)
      .nullable()
      .transform((value) => value ?? []),
    clicks: z
      .array(nullableNumber)
      .nullable()
      .transform((value) => value ?? []),
    leads: z
      .array(count)
      .nullable()
      .transform((value) => value ?? []),
  }),
  connections: z.array(
    z.object({
      id,
      provider: z.string(),
      name: nullableString,
      status: z.string(),
      last_synced_at: nullableString,
      last_attempt_at: nullableString,
      last_error_code: nullableString,
      sync_requested_at: nullableString,
      last_finished_at: nullableString.default(null),
      last_campaign_count: nullableNumber.default(null),
      account_ids: z.array(z.string()).default([]),
    }),
  ),
});
export type AdsPage = z.infer<typeof adsSchema>;

export function fetchAdCampaigns(
  input: { platform: AdPlatform; from: string; to: string },
  signal?: AbortSignal,
) {
  return read(
    'get_ad_campaigns_page',
    {
      target_platform: input.platform,
      target_from: input.from,
      target_to: input.to,
      target_branch_id: null,
    },
    adsSchema,
    signal,
  );
}

export const adActivities = {
  RUNNING: 'Running now',
  LAST_7: 'Ran in the last 7 days',
  LAST_14: 'Ran in the last 14 days',
  LAST_28: 'Ran in the last 28 days',
  STOPPED: 'Not running',
  ANY: 'Any time',
} as const;
export type AdActivity = keyof typeof adActivities;
export const adSorts = {
  SPENT: 'Most spent',
  RESULTS: 'Most results',
  COST_PER_RESULT: 'Lowest cost per result',
  LAST_ACTIVE: 'Last active',
} as const;
export type AdSort = keyof typeof adSorts;

const adListSchema = z.object({
  activity: z.enum(['RUNNING', 'LAST_7', 'LAST_14', 'LAST_28', 'STOPPED', 'ANY']),
  total: count,
  records: z.array(
    z.object({
      id,
      name: z.string(),
      platform: z.string(),
      status: z.string(),
      objective: nullableString,
      branch: nullableString,
      spend: nullableNumber,
      impressions: nullableNumber,
      clicks: nullableNumber,
      ctr: nullableNumber,
      results: nullableNumber,
      cost_per_result: nullableNumber,
      crm_leads: count,
      bookings: count,
      last_active: nullableString,
    }),
  ),
});

/** `activity` null: running campaigns, or all of them when none runs. */
export function fetchAdCampaignList(
  input: {
    platform: AdPlatform;
    from: string;
    to: string;
    search: string;
    activity: AdActivity | null;
    sort: AdSort;
    page: number;
    pageSize: number;
  },
  signal?: AbortSignal,
) {
  return read(
    'get_ad_campaign_list',
    {
      target_platform: input.platform,
      target_from: input.from,
      target_to: input.to,
      target_branch_id: null,
      target_search: input.search.trim().slice(0, 100),
      target_activity: input.activity ?? 'AUTO',
      target_sort: input.sort,
      target_page: input.page,
      target_page_size: input.pageSize,
    },
    adListSchema,
    signal,
  );
}

/** Meta's OUTCOME_LEADS and Google's PERFORMANCE_MAX in plain words. */
export function adObjectiveLabel(objective: string | null) {
  if (!objective) return null;
  const words = objective
    .replace(/^OUTCOME_/, '')
    .replaceAll('_', ' ')
    .toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** Running, Paused, In review… from the platform's own delivery status. */
export function adStatusText(status: string) {
  const known: Record<string, string> = {
    ACTIVE: 'Running',
    ENABLED: 'Running',
    PAUSED: 'Paused',
    CAMPAIGN_PAUSED: 'Paused',
    ADSET_PAUSED: 'Paused',
    ARCHIVED: 'Ended',
    REMOVED: 'Ended',
    DELETED: 'Ended',
    DRAFT: 'Draft',
    DISAPPROVED: 'Not approved',
    PENDING_REVIEW: 'In review',
    IN_PROCESS: 'In review',
    WITH_ISSUES: 'Has a problem',
    PENDING_BILLING_INFO: 'Needs billing details',
    UNKNOWN: 'Status not sent',
  };
  const words = status.replaceAll('_', ' ').toLowerCase();
  return known[status] ?? words.charAt(0).toUpperCase() + words.slice(1);
}

const adDetailSchema = z.object({
  id,
  name: z.string(),
  platform: z.string(),
  status: z.string(),
  external_campaign_id: nullableString,
  budget: nullableNumber,
  currency: z.string(),
  objective: nullableString,
  effective_status: nullableString,
  launched_at: nullableString,
  daily_budget: nullableNumber,
  lifetime_budget: nullableNumber,
  figures: z
    .object({
      spend: nullableNumber,
      impressions: nullableNumber,
      clicks: nullableNumber,
      reach: nullableNumber,
      results: nullableNumber,
      crm_leads: count,
      qualified: count,
      bookings: count,
    })
    .nullable(),
  ads: z.array(
    z.object({
      id,
      name: z.string(),
      type: nullableString,
      status: z.string(),
      thumbnail_url: nullableString,
      text: nullableString.default(null),
      preview_url: nullableString,
      created_at: nullableString,
      updated_at: nullableString,
      spend: nullableNumber,
      results: nullableNumber,
      impressions: nullableNumber,
      clicks: nullableNumber,
    }),
  ),
  ads_total: count,
  days: z.array(
    z.object({
      date: z.string(),
      spend: nullableNumber,
      impressions: nullableNumber,
      clicks: nullableNumber,
      provider_leads: nullableNumber,
      conversions: nullableNumber,
      reach: nullableNumber,
      source: z.string(),
    }),
  ),
  leads: z.array(
    z.object({
      id,
      customer_name: nullableString,
      created_at: z.string(),
      stage: z.string(),
      model: nullableString,
      branch: nullableString,
    }),
  ),
});
export type AdCampaignDetail = z.infer<typeof adDetailSchema>;

export function fetchAdCampaignDetail(
  input: { campaignId: string; from: string; to: string },
  signal?: AbortSignal,
) {
  return read(
    'get_ad_campaign_detail',
    { target_campaign_id: input.campaignId, target_from: input.from, target_to: input.to },
    adDetailSchema,
    signal,
  );
}

export function requestAdSync(connectionId: string) {
  return call(
    'request_ad_sync',
    { target_connected_account_id: connectionId },
    z.object({ id }).passthrough(),
  );
}

const SYNC_WAIT_MS = 10 * 60_000;

/** Someone pressed Sync now and the read has not ended. Given up on after ten minutes. */
export function adSyncPending(row: AdsPage['connections'][number], now = Date.now()) {
  if (!row.sync_requested_at) return false;
  const asked = new Date(row.sync_requested_at).getTime();
  if (now - asked > SYNC_WAIT_MS) return false;
  return !row.last_finished_at || new Date(row.last_finished_at).getTime() < asked;
}

/** Why an ad account has no numbers yet, in plain words. */
export function adSyncText(code: string | null) {
  if (!code) return null;
  if (code.includes('DECRYPT') || code.includes('CREDENTIAL_MISSING'))
    return 'The saved login of this ad account can no longer be opened. Ask your admin to reconnect it under Integrations.';
  if (code.startsWith('META_ADS_')) {
    if (code.includes('RATE_LIMITED'))
      return 'Meta is limiting requests right now; it tries again on its own.';
    if (code.includes('TOKEN_INVALID'))
      return 'Meta refused the sign-in. Ask your admin to reconnect Meta ads.';
    if (code.includes('PERMISSION_DENIED') || code.includes('ACCOUNT_NOT_FOUND'))
      return 'Meta refused access to this ad account. Ask your admin to check its access.';
  }
  if (code.includes('API_VERSION_MISSING'))
    return 'Waiting for the server to set the Google Ads API version. Ask the platform team.';
  if (code.includes('PROJECT_NOT_APPROVED'))
    return 'Google has not yet approved this CRM to read real ad accounts. The platform team is applying.';
  if (code.includes('MANAGER_ACCOUNT'))
    return 'This is a manager account, which has no campaigns of its own. Ask your admin to pick the ad account under it.';
  if (code.includes('CUSTOMER_NOT_CHOSEN'))
    return 'No Google Ads account is chosen on this connection. Ask your admin to pick one.';
  if (code.includes('TOKEN_INVALID') || code.includes('OAUTH'))
    return 'Google refused the sign-in. Ask your admin to reconnect Google Ads.';
  if (code.includes('PERMISSION_DENIED'))
    return 'Google refused access to this ad account. Ask your admin to check its access.';
  if (code.includes('RATE_LIMITED')) return 'Google is limiting requests; it tries again tomorrow.';
  return 'The last read failed; it tries again on the next pass.';
}

// ------------------------------------------------------------------ calendar and post groups
const calendarItemSchema = z.object({
  kind: z.enum(['POST', 'SINGLE_POST', 'BULK', 'DRIP', 'OCCASION']),
  id,
  title: z.string(),
  at: z.string(),
  date: z.string().optional(),
  scheduled: z.boolean().optional(),
  status: z.string().optional(),
  platforms: z.array(z.string()).optional(),
  channel: nullableString.optional(),
  recipients: count.optional(),
  occasion_kind: z.string().optional(),
  idea: nullableString.optional(),
  own: z.boolean().optional(),
  created_by: nullableString.optional(),
  created_by_name: nullableString.optional(),
  branch: nullableString.optional(),
  version: version.optional(),
  picture_file_id: nullableString.optional(),
  rejection_reason: nullableString.optional(),
});
export type CalendarItem = z.infer<typeof calendarItemSchema>;
const calendarSchema = z.object({
  is_lead: z.boolean(),
  viewer_id: id,
  show_festivals: z.boolean(),
  approvals_waiting: count,
  sent_back: count,
  items: z.array(calendarItemSchema),
});
export type ContentCalendar = z.infer<typeof calendarSchema>;

export function fetchContentCalendar(input: { from: string; to: string }, signal?: AbortSignal) {
  return read(
    'get_content_calendar',
    { target_from: input.from, target_to: input.to, target_branch_id: null },
    calendarSchema,
    signal,
  );
}

const postSchema = z.object({
  id,
  version,
  platform: z.string(),
  content: z.string(),
  status: z.string(),
  connected_account_id: nullableString,
  account: nullableString,
  published_at: nullableString,
  provider_post_id: nullableString,
  safe_error_code: nullableString,
  metrics: z.record(z.string(), z.unknown()).nullable(),
  metrics_synced_at: nullableString,
});
const groupSchema = z.object({
  id,
  version,
  title: z.string(),
  branch_id: nullableString,
  branch: nullableString,
  status: z.string(),
  view_status: z.string(),
  scheduled_for: nullableString,
  asset_id: nullableString,
  asset: z
    .object({ id, name: z.string(), object_file_id: id, mime_type: nullableString })
    .nullable(),
  occasion: z.object({ id, name: z.string(), date: z.string(), idea: nullableString }).nullable(),
  campaign_id: nullableString,
  created_by: id,
  created_by_name: nullableString,
  created_at: z.string(),
  submitted_at: nullableString,
  approved_by_name: nullableString,
  approved_at: nullableString,
  rejection_reason: nullableString,
  posts: z.array(postSchema),
  approval: z
    .object({ id, status: z.string(), requested_at: z.string(), note: nullableString })
    .nullable(),
  events: z.array(
    z.object({
      event: z.string(),
      note: nullableString,
      at: z.string(),
      actor: nullableString,
      metadata: z.record(z.string(), z.unknown()).nullable(),
    }),
  ),
  is_lead: z.boolean(),
  viewer_id: id,
  can_edit: z.boolean(),
  can_approve: z.boolean(),
  picture_file_id: nullableString.optional().transform((value) => value ?? null),
});
export type PostGroup = z.infer<typeof groupSchema>;

export function fetchPostGroup(groupId: string, signal?: AbortSignal) {
  return read('get_post_group_detail', { target_group_id: groupId }, groupSchema, signal);
}

const composerSchema = z.object({
  is_lead: z.boolean(),
  platforms: z.array(
    z.object({
      platform: z.string(),
      label: z.string(),
      limit: count,
      media: z.enum(['IMAGE_OPTIONAL', 'IMAGE_REQUIRED', 'VIDEO_REQUIRED']),
      connections: z.array(z.object({ id, display_name: z.string() })),
    }),
  ),
  assets: z.array(
    z.object({ id, name: z.string(), mime_type: nullableString, object_file_id: id }),
  ),
  branches: z.array(z.object({ id, name: z.string() })),
  all_branches: z.boolean(),
  occasions: z.array(z.object({ id, name: z.string(), date: z.string(), idea: nullableString })),
});
export type ComposerOptions = z.infer<typeof composerSchema>;

export function fetchComposerOptions(signal?: AbortSignal) {
  return read('get_post_composer_options', {}, composerSchema, signal);
}

export type PostGroupInput = {
  title: string;
  branch_id: string | null;
  occasion_id: string | null;
  asset_id: string | null;
  scheduled_for: string | null;
  note?: string | null;
  posts: Array<{ platform: string; content: string; connected_account_id: string | null }>;
};

export function savePostGroup(input: {
  groupId: string | null;
  version: number | null;
  group: PostGroupInput;
  action: 'DRAFT' | 'SUBMIT';
  requestId: string;
}) {
  return call(
    'save_post_group',
    {
      target_group_id: input.groupId,
      expected_version: input.version,
      target_group: input.group,
      target_action: input.action,
      target_request_id: input.requestId,
    },
    groupSchema.passthrough(),
  );
}

export function reschedulePostGroup(input: { groupId: string; version: number; at: string }) {
  return call(
    'reschedule_post_group',
    {
      target_group_id: input.groupId,
      expected_version: input.version,
      target_scheduled_for: input.at,
    },
    groupSchema.passthrough(),
  );
}

export function cancelPostGroup(input: { groupId: string; version: number; reason: string }) {
  return call(
    'cancel_post_group',
    {
      target_group_id: input.groupId,
      expected_version: input.version,
      target_reason: input.reason,
    },
    groupSchema.passthrough(),
  );
}

// ------------------------------------------------------------------ approvals
const approvalSchema = z.object({
  id,
  kind: z.string(),
  resource_id: id,
  title: z.string(),
  status: z.string(),
  note: nullableString,
  requested_by: id,
  requested_by_name: nullableString,
  requested_at: z.string(),
  decided_by_name: nullableString,
  decided_at: nullableString,
  decision_note: nullableString,
  branch: nullableString,
  scheduled_for: nullableString,
  detail: z.record(z.string(), z.unknown()).nullable(),
});
export type MarketingApproval = z.infer<typeof approvalSchema>;
export const approvalViews = ['PENDING', 'MINE', 'DECIDED', 'ALL'] as const;
export type ApprovalView = (typeof approvalViews)[number];
const approvalsSchema = z.object({
  is_lead: z.boolean(),
  counts: z.record(z.string(), count),
  rows: z.array(approvalSchema),
});

/** A post's picture, first lines and platforms, or a bulk send's audience, from an approval row. */
export function approvalDetail(row: MarketingApproval) {
  const detail = (row.detail ?? {}) as Record<string, unknown>;
  const audience = (detail.audience ?? {}) as Record<string, unknown>;
  return {
    pictureFileId: typeof detail.picture_file_id === 'string' ? detail.picture_file_id : null,
    text: typeof detail.text === 'string' ? detail.text : null,
    platforms: Array.isArray(detail.platforms) ? (detail.platforms as string[]) : [],
    channel: typeof detail.channel === 'string' ? detail.channel : null,
    recipients: typeof detail.recipients === 'number' ? detail.recipients : null,
    temperatures: Array.isArray(audience.temperature) ? (audience.temperature as string[]) : [],
  };
}

export function fetchMarketingApprovals(view: ApprovalView, signal?: AbortSignal) {
  return read('get_marketing_approvals', { target_status: view }, approvalsSchema, signal);
}

export function decideMarketingItem(input: {
  approvalId: string;
  approve: boolean;
  note: string | null;
}) {
  return call(
    'decide_marketing_item',
    {
      target_approval_id: input.approvalId,
      target_approve: input.approve,
      target_note: input.note,
    },
    z.object({ id, status: z.string() }).passthrough(),
  );
}

export function withdrawMarketingApproval(approvalId: string) {
  return call(
    'withdraw_marketing_approval',
    { target_approval_id: approvalId },
    z.object({ id, status: z.string() }).passthrough(),
  );
}

export function rescheduleBulkCampaign(input: { campaignId: string; version: number; at: string }) {
  return call(
    'reschedule_bulk_campaign',
    {
      target_campaign_id: input.campaignId,
      expected_version: input.version,
      target_scheduled_for: input.at,
    },
    z.object({ id, status: z.string() }).passthrough(),
  );
}

// ------------------------------------------------------------------ performance and settings
const performanceSchema = z.object({
  is_lead: z.boolean(),
  person_id: id,
  person_name: nullableString,
  kpis: z.object({
    posts_published: count,
    engagement: z.coerce.number(),
    views: z.coerce.number(),
    post_groups: count,
    post_groups_published: count.default(0),
    platform_posts: count.default(0),
    first_time_approved: count,
    rejected: count,
    bulk_campaigns: count,
    bulk_recipients: count,
    ai_images: count,
    approvals_decided: count,
    waiting_now: count,
    comments_replied: count,
    average_approval_hours: nullableNumber,
  }),
  days: z
    .array(z.object({ date: z.string(), posts: count, campaigns: count }))
    .nullable()
    .transform((value) => value ?? []),
  people: z.array(
    z.object({
      id,
      name: z.string(),
      role: nullableString,
      posts_published: count,
      post_groups: count,
      rejected: count,
      waiting: count,
      bulk_campaigns: count,
      ai_images: count,
    }),
  ),
});
export type MarketingPerformance = z.infer<typeof performanceSchema>;

export function fetchMarketingPerformance(
  input: { from: string; to: string; userId: string | null },
  signal?: AbortSignal,
) {
  return read(
    'get_marketing_performance',
    { target_from: input.from, target_to: input.to, target_user_id: input.userId },
    performanceSchema,
    signal,
  );
}

const occasionSchema = z.object({
  id,
  version,
  date: z.string(),
  name: z.string(),
  kind: z.string(),
  idea: nullableString,
  branch_id: nullableString,
  branch: nullableString,
  own: z.boolean(),
  hidden: z.boolean().optional(),
});
export type MarketingOccasion = z.infer<typeof occasionSchema>;
const settingsSchema = z.object({
  is_lead: z.boolean(),
  version,
  settings: z.object({
    quiet_source_hours: count,
    quiet_source_min_daily: z.coerce.number(),
    quiet_source_alerts: z.boolean(),
    approval_reminder_hours: count,
    show_festivals: z.boolean(),
  }),
  occasions: z.array(occasionSchema),
});
export type MarketingSettings = z.infer<typeof settingsSchema>;

export function fetchMarketingSettings(signal?: AbortSignal) {
  return read('get_marketing_settings', {}, settingsSchema, signal);
}

export function saveMarketingSettings(input: {
  version: number;
  settings: MarketingSettings['settings'];
}) {
  return call(
    'save_marketing_settings',
    { expected_version: input.version, target_settings: input.settings },
    settingsSchema,
  );
}

export function setOccasionHidden(occasionId: string, hidden: boolean) {
  return call(
    'set_marketing_occasion_hidden',
    { target_occasion_id: occasionId, target_hidden: hidden },
    z.object({ id, hidden: z.boolean() }),
  );
}

export function countBulkAudience(
  input: { channel: string; branchId: string | null; filter: Record<string, unknown> },
  signal?: AbortSignal,
) {
  return read(
    'count_bulk_audience',
    {
      target_channel: input.channel,
      target_branch_id: input.branchId,
      target_audience_filter: input.filter,
    },
    z.object({ people: count }),
    signal,
  );
}

// ------------------------------------------------------------------ review results (read-only)
const reviewResultsSchema = z.object({
  from: z.string(),
  to: z.string(),
  kpis: z.object({
    reviews: count,
    average: nullableNumber,
    five_star: count,
    sent_to_google: count,
    low: count,
  }),
  stars: z.array(z.object({ stars: count, count })),
  by_branch: z.array(
    z.object({ name: z.string(), reviews: count, average: nullableNumber, sent_to_google: count }),
  ),
  by_month: z.array(z.object({ month: z.string(), reviews: count, average: nullableNumber })),
  latest: z.array(
    z.object({
      id,
      rating: count,
      comments: nullableString,
      rated_at: z.string(),
      customer: nullableString,
      branch: nullableString,
      sent_to_google: z.boolean(),
    }),
  ),
});
export type ReviewResults = z.infer<typeof reviewResultsSchema>;

export function fetchReviewResults(input: { from: string; to: string }, signal?: AbortSignal) {
  return read(
    'get_review_results',
    { target_from: input.from, target_to: input.to, target_branch_id: null },
    reviewResultsSchema,
    signal,
  );
}

export function saveMarketingOccasion(input: {
  occasionId: string | null;
  version: number | null;
  occasion: {
    date: string;
    name: string;
    kind: string;
    idea: string | null;
    branch_id: string | null;
  };
  remove?: boolean;
}) {
  return call(
    'save_marketing_occasion',
    {
      target_occasion_id: input.occasionId,
      expected_version: input.version,
      target_occasion: input.occasion,
      target_remove: input.remove ?? false,
    },
    settingsSchema,
  );
}

// ------------------------------------------------------------------ AI captions
const captionResultSchema = z.discriminatedUnion('mode', [
  z.object({
    mode: z.literal('CAPTIONS'),
    captions: z.array(
      z.object({
        platform: z.string(),
        options: z.array(z.string()),
        hashtags: z.array(z.string()),
      }),
    ),
    credits_charged: count,
  }),
  z.object({
    mode: z.literal('IDEAS'),
    ideas: z.array(z.object({ day: nullableString, title: z.string(), caption: z.string() })),
    credits_charged: count,
  }),
]);
export type CaptionResult = z.infer<typeof captionResultSchema>;

export type CaptionBrief = {
  mode: 'CAPTIONS' | 'IDEAS';
  topic?: string;
  model?: string;
  offer?: string;
  occasion?: string;
  branch?: string;
  tone?: string;
  language?: string;
  week_of?: string;
  platforms: string[];
};

export async function writeCaptions(brief: CaptionBrief, requestId: string) {
  const { data, error } = await createClient().functions.invoke<{
    ok: boolean;
    data: unknown;
    error: { code: string; message: string } | null;
  }>('ai-caption', { body: { ...brief, request_id: requestId } });
  if (error) {
    // The function's envelope carries the stable code; surface it for marketingErrorText.
    const context = (error as { context?: Response }).context;
    const body = context ? await context.json().catch(() => null) : null;
    throw new Error(body?.error?.code ?? 'CAPTION_FAILED');
  }
  if (!data?.ok) throw new Error(data?.error?.code ?? 'CAPTION_FAILED');
  return captionResultSchema.parse(data.data);
}

/** The keys a desk change can move, so every open view refreshes. */
export const marketingQueryFamilies = [
  'marketing-desk',
  'marketing',
  'marketing-automation',
  'bulk-campaigns',
  'bulk-campaign-workspace',
  'social-calendar',
] as const;
