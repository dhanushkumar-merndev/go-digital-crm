import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';

const count = z.coerce.number().int();
export const alertKinds = {
  REVIEW: 'Waiting for your review',
  PAYMENT: 'Late payments',
  CREDITS: 'No Credits left',
  BACKUP: 'Backups',
  CONNECTION: 'Broken connections',
  QUIET: 'Gone quiet',
} as const;
export type AlertKind = keyof typeof alertKinds;
const kindSchema = z.enum(['REVIEW', 'PAYMENT', 'CREDITS', 'BACKUP', 'CONNECTION', 'QUIET']);

const alertsSchema = z.object({
  open: z.array(
    z.object({
      id: z.uuid(),
      kind: kindSchema,
      serious: z.boolean(),
      title: z.string(),
      detail: z.string(),
      href: z.string().startsWith('/super-admin/'),
      opened_at: z.string(),
    }),
  ),
  fixed: z.array(
    z.object({
      id: z.uuid(),
      kind: kindSchema,
      title: z.string(),
      opened_at: z.string(),
      closed_at: z.string(),
    }),
  ),
  days: z.array(z.object({ day: z.string(), opened: count, fixed: count })),
  settings: z.object({
    email_enabled: z.boolean(),
    muted_kinds: z.array(kindSchema),
    quiet_days: count,
    bill_reminders: z.boolean(),
  }),
});
export type PlatformAlerts = z.infer<typeof alertsSchema>;

export const setupSteps = {
  SIGN_IN: 'Owner signed in',
  APPROVED: 'Details approved',
  BRANCH: 'Branch added',
  USERS: '3 or more users',
  WHATSAPP: 'WhatsApp connected',
  LEAD_SOURCE: 'Lead source connected',
  FIRST_LEAD: 'First lead',
  FIRST_BOOKING: 'First booking',
} as const;
export type SetupStep = keyof typeof setupSteps;
export const setupStepKeys = Object.keys(setupSteps) as SetupStep[];
const stepSchema = z.enum(setupStepKeys as [SetupStep, ...SetupStep[]]);
const setupSchema = z.object({
  total: count,
  dealerships: count,
  finished: count,
  long_stuck: count,
  days_to_first_lead: z.coerce.number().nullable(),
  steps: z.array(z.object({ key: stepSchema, done: count, stuck: count })),
  rows: z.array(
    z.object({
      organization_id: z.uuid(),
      name: z.string(),
      status: z.string(),
      plan_name: z.string().nullable(),
      created_at: z.string(),
      last_sign_in_at: z.string().nullable(),
      done: z.array(stepSchema),
      stuck: stepSchema.nullable(),
    }),
  ),
});

const announcementsSchema = z.object({
  rows: z.array(
    z.object({
      id: z.uuid(),
      title: z.string(),
      body: z.string().nullable(),
      tone: z.enum(['INFO', 'WARNING']),
      audience: z.enum(['EVERYONE', 'ADMINS']),
      organization_ids: z.array(z.uuid()).nullable(),
      starts_at: z.string(),
      ends_at: z.string(),
      version: count,
      state: z.enum(['STOPPED', 'ENDED', 'PLANNED', 'SHOWING']),
      names: z.string().nullable(),
      closed_by: count,
      created_by: z.string().nullable(),
    }),
  ),
  dealerships: z.array(z.object({ id: z.uuid(), name: z.string() })),
});
export type PlatformAnnouncement = z.infer<typeof announcementsSchema>['rows'][number];

async function call<T>(
  schema: z.ZodType<T>,
  name: string,
  args: Record<string, unknown> = {},
  signal?: AbortSignal,
) {
  const request = createClient().rpc(name, args);
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return schema.parse(data);
}

export const usePlatformAlerts = () =>
  useQuery({
    queryKey: ['platform-alerts'],
    queryFn: ({ signal }) => call(alertsSchema, 'get_platform_alerts', {}, signal),
    staleTime: 60_000,
  });
export const saveAlertSettings = (settings: PlatformAlerts['settings']) =>
  call(z.unknown(), 'save_platform_alert_settings', {
    target_email: settings.email_enabled,
    target_muted: settings.muted_kinds,
    target_quiet_days: settings.quiet_days,
    target_bill_reminders: settings.bill_reminders,
  });

export const useSetupProgress = (
  search: string,
  step: SetupStep | null,
  finished: boolean,
  page: number,
) =>
  useQuery({
    queryKey: ['platform-setup-progress', search, step, finished, page],
    queryFn: ({ signal }) =>
      call(
        setupSchema,
        'get_platform_setup_progress',
        {
          target_search: search || null,
          target_step: step,
          target_finished: finished,
          target_page: page,
        },
        signal,
      ),
    placeholderData: keepPreviousData,
    staleTime: 60_000,
  });

export const useAnnouncements = () =>
  useQuery({
    queryKey: ['platform-announcements'],
    queryFn: ({ signal }) => call(announcementsSchema, 'get_platform_announcements', {}, signal),
    staleTime: 60_000,
  });
export const saveAnnouncement = (input: {
  id: string | null;
  title: string;
  body: string;
  tone: 'INFO' | 'WARNING';
  audience: 'EVERYONE' | 'ADMINS';
  organizationIds: string[] | null;
  startsAt: string;
  endsAt: string;
  version: number | null;
  requestId: string;
}) =>
  call(z.unknown(), 'save_platform_announcement', {
    target_id: input.id,
    target_title: input.title,
    target_body: input.body,
    target_tone: input.tone,
    target_audience: input.audience,
    target_organization_ids: input.organizationIds,
    target_starts_at: input.startsAt,
    target_ends_at: input.endsAt,
    expected_version: input.version,
    target_request_id: input.requestId,
  });
export const stopAnnouncement = (id: string) =>
  call(z.unknown(), 'stop_platform_announcement', { target_id: id });

export const useMyAnnouncements = (enabled: boolean) =>
  useQuery({
    queryKey: ['my-announcements'],
    queryFn: ({ signal }) =>
      call(
        z.array(
          z.object({
            id: z.uuid(),
            title: z.string(),
            body: z.string().nullable(),
            tone: z.enum(['INFO', 'WARNING']),
          }),
        ),
        'get_my_announcements',
        {},
        signal,
      ),
    enabled,
    // Someone who keeps one page open all day still sees tonight's update in time.
    refetchInterval: 5 * 60_000,
    staleTime: 60_000,
  });
export const closeAnnouncement = (id: string) =>
  call(z.unknown(), 'close_my_announcement', { target_id: id });
