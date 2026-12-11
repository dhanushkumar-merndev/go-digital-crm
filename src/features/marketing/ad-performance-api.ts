import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';

const money = z.coerce.number().nullable().optional();
const count = z.coerce.number().int().nonnegative().catch(0);

const campaignSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  platform: z.string(),
  status: z.string(),
  objective: z.string().nullable().optional(),
  effective_status: z.string().nullable().optional(),
  created_time: z.string().nullable().optional(),
  daily_budget: money,
  lifetime_budget: money,
  last_active: z.string().nullable().optional(),
  spend: z.coerce.number(),
  impressions: count,
  clicks: count,
  link_clicks: count,
  provider_leads: count,
  crm_leads: count,
  qualified: count,
  bookings: count,
});

const accountSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  status: z.string(),
  last_synced_at: z.string().nullable(),
  last_error_code: z.string().nullable(),
  currency: z.string(),
  account_status: z.coerce.number().nullable().optional(),
  amount_spent: money,
  balance: money,
  spend_cap: money,
  remaining_to_cap: money,
  is_prepay_account: z.boolean().nullable().optional(),
  funding_display: z.string().nullable().optional(),
  reach_30d: z.coerce.number().nullable().optional(),
});

const adPerformanceSchema = z.object({
  from: z.string(),
  to: z.string(),
  currency: z.string(),
  connected: z.boolean(),
  last_synced_at: z.string().nullable(),
  totals: z.object({
    spend: z.coerce.number(),
    impressions: count,
    clicks: count,
    link_clicks: count,
    active_campaigns: count,
    campaigns: count,
    provider_leads: count,
    crm_leads: count,
    qualified: count,
    bookings: count,
  }),
  campaigns: z.array(campaignSchema),
  daily: z.array(
    z.object({ date: z.string(), spend: z.coerce.number(), leads: z.coerce.number() }),
  ),
  accounts: z.array(accountSchema),
});

export type AdPerformance = z.infer<typeof adPerformanceSchema>;
export type AdPerformanceDays = 7 | 30 | 90;

/** Ad spend and results for the caller's branch scope, read-only (report.view or marketing.view). */
export async function fetchAdPerformance(days: AdPerformanceDays, signal?: AbortSignal) {
  const today = new Date();
  const from = new Date(today.getTime() - (days - 1) * 86_400_000);
  const iso = (date: Date) =>
    new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(date);
  let request = createClient().rpc('get_ad_performance', {
    target_from: iso(from),
    target_to: iso(today),
    target_timezone: 'Asia/Kolkata',
  });
  if (signal) request = request.abortSignal(signal);
  const { data, error } = await request;
  if (error) throw error;
  return adPerformanceSchema.parse(data);
}
