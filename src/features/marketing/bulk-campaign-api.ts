import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';

export const bulkChannels = ['WHATSAPP', 'SMS', 'EMAIL'] as const;
export type BulkChannel = (typeof bulkChannels)[number];

const campaignSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  channel: z.enum(bulkChannels),
  status: z.enum(['PENDING_APPROVAL', 'QUEUED', 'RUNNING', 'COMPLETED', 'CANCELLED', 'REJECTED']),
  recipient_count: z.coerce.number().int().nonnegative(),
  sent: z.coerce.number().int().nonnegative(),
  failed: z.coerce.number().int().nonnegative(),
  pending: z.coerce.number().int().nonnegative(),
  created_at: z.string(),
  // The Digital Marketing desk's plan and approval (owner plan 2026-12-17).
  scheduled_for: z.string().nullable().optional(),
  version: z.coerce.number().int().nonnegative().optional(),
  created_by: z.string().nullable().optional(),
  created_by_name: z.string().nullable().optional(),
  approved_by_name: z.string().nullable().optional(),
  rejection_reason: z.string().nullable().optional(),
  approval_id: z.string().nullable().optional(),
});
const workspaceSchema = z.object({
  is_lead: z.boolean().optional(),
  viewer_id: z.string().optional(),
  records: z.array(campaignSchema),
  total: z.coerce.number().int().nonnegative(),
});

export type BulkCampaign = z.infer<typeof campaignSchema>;
export const bulkCampaignKey = (page: number) => ['bulk-campaign-workspace', page] as const;

export async function fetchBulkCampaigns(page: number, signal?: AbortSignal) {
  const request = createClient().rpc('get_bulk_campaign_workspace', {
    target_page: page,
    target_page_size: 25,
  });
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return workspaceSchema.parse(data);
}

/**
 * The audience is resolved and frozen when the campaign is created, so the
 * recipient list is exactly what was counted at review time.
 */
export type BulkAudienceFilter = {
  lifecycle_status?: string[];
  temperature?: string[];
  source?: string[];
  created_within_days?: number;
};

export async function createBulkCampaign(input: {
  name: string;
  channel: BulkChannel;
  templateId: string;
  templateVariables: Record<string, string>;
  assetId: string | null;
  branchId: string | null;
  audienceFilter: BulkAudienceFilter;
  /** India-time send moment; null sends as soon as it is approved. */
  scheduledFor?: string | null;
}) {
  const { data, error } = await createClient().rpc('create_bulk_campaign', {
    target_name: input.name,
    target_channel: input.channel,
    target_template_id: input.templateId,
    target_template_variables: input.templateVariables,
    target_asset_id: input.assetId,
    target_branch_id: input.branchId,
    target_audience_filter: input.audienceFilter,
    target_request_id: globalThis.crypto.randomUUID(),
    target_scheduled_for: input.scheduledFor ?? null,
  });
  if (error) throw error;
  return z
    .object({
      id: z.uuid(),
      recipient_count: z.coerce.number().int().nonnegative(),
      status: z.string(),
      replayed: z.boolean(),
    })
    .parse(data);
}

export async function cancelBulkCampaign(campaignId: string) {
  const { data, error } = await createClient().rpc('cancel_bulk_campaign', {
    target_campaign_id: campaignId,
  });
  if (error) throw error;
  return Number(data ?? 0);
}

export function getBulkCampaignErrorMessage(error: unknown) {
  const message = error instanceof Error ? error.message : String(error ?? '');
  if (message.includes('BULK_CAMPAIGN_TEMPLATE_CHANNEL_MISMATCH'))
    return 'That approved template belongs to a different channel than the one you picked.';
  if (message.includes('BULK_CAMPAIGN_TEMPLATE_NOT_APPROVED'))
    return 'Pick a template the provider has approved. A blast cannot send free text.';
  if (message.includes('BULK_CAMPAIGN_ASSET_NOT_FOUND'))
    return 'That asset is no longer in the library. Pick another.';
  if (message.includes('BULK_CAMPAIGN_BRANCH_REQUIRED'))
    return 'Pick the showroom this send is for.';
  if (message.includes('BULK_CAMPAIGN_SCOPE_DENIED'))
    return 'That branch is outside your assigned scope.';
  if (message.includes('MARKETING_AUTOMATION_PERMISSION_REQUIRED'))
    return 'You are not allowed to create or cancel bulk campaigns.';
  return 'The campaign could not be created. Try again in a moment.';
}

// ------------------------------------------------------------------ the desk's Bulk Campaigns page
// Tabs with counts, the month's numbers and one campaign's detail (owner review 2026-12-17).
export const bulkViews = ['WAITING', 'SCHEDULED', 'SENDING', 'FINISHED', 'ALL'] as const;
export type BulkView = (typeof bulkViews)[number];
const whole = z.coerce.number().int().nonnegative();
const pageRecordSchema = campaignSchema.extend({
  branch: z.string().nullable().optional(),
  audience: z.record(z.string(), z.unknown()).nullable().optional(),
});
export type BulkCampaignRow = z.infer<typeof pageRecordSchema>;
const pageSchema = z.object({
  is_lead: z.boolean(),
  viewer_id: z.string(),
  counts: z.record(z.string(), whole),
  kpis: z.object({ sent_month: whole, people_month: whole, failed_month: whole, waiting: whole }),
  total: whole,
  records: z.array(pageRecordSchema),
});
export type BulkCampaignsPage = z.infer<typeof pageSchema>;

export async function fetchBulkCampaignsPage(
  input: {
    view: BulkView;
    page: number;
    pageSize: number;
    search?: string;
    channel?: BulkChannel | null;
    branchId?: string | null;
  },
  signal?: AbortSignal,
) {
  const request = createClient().rpc('get_bulk_campaigns_page', {
    target_view: input.view,
    target_page: input.page,
    target_page_size: input.pageSize,
    target_search: input.search?.trim() || null,
    target_channel: input.channel ?? null,
    target_branch_id: input.branchId ?? null,
  });
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return pageSchema.parse(data);
}

const detailSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  channel: z.string(),
  status: z.string(),
  scheduled_for: z.string().nullable(),
  created_at: z.string(),
  recipient_count: whole,
  audience: z.record(z.string(), z.unknown()).nullable(),
  rejection_reason: z.string().nullable(),
  template: z.string().nullable(),
  picture_file_id: z.string().nullable(),
  branch: z.string().nullable(),
  created_by_name: z.string().nullable(),
  approved_by_name: z.string().nullable(),
  by_status: z.record(z.string(), whole),
  failures: z.array(z.object({ code: z.string(), people: whole })),
});
export type BulkCampaignDetail = z.infer<typeof detailSchema>;

export async function fetchBulkCampaignDetail(campaignId: string, signal?: AbortSignal) {
  const request = createClient().rpc('get_bulk_campaign_detail', {
    target_campaign_id: campaignId,
  });
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return detailSchema.parse(data);
}

/** Why some people were not sent to, in words (never the raw code). */
export function bulkFailureText(code: string) {
  if (code === 'LEAD_IS_DORMANT')
    return 'Marked do-not-contact (DORMANT) before the send; skipped on purpose.';
  if (code === 'CAMPAIGN_WITHDRAWN') return 'Taken back before sending.';
  if (code.includes('CANCEL')) return 'Cancelled before sending.';
  if (code.includes('REJECTED'))
    return 'The provider refused the message (address or template). Check the template.';
  if (code.includes('TEMPLATE')) return 'The template could not be used. Check it is approved.';
  if (code.includes('CREDIT')) return 'Not enough Credits when it tried to send.';
  if (code.includes('NOT_CONNECTED') || code.includes('CONFIGURED'))
    return 'The channel is not connected. Ask your admin.';
  return 'The provider did not accept it after several tries.';
}
