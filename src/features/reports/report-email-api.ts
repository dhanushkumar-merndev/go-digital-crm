import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';
import { readRpc } from '@/lib/supabase/read-rpc';

/** Weekly and monthly report emails (migration 202612090046). */
export type ReportEmailPeriod = 'WEEKLY' | 'MONTHLY';

const runSchema = z.object({
  created_at: z.string(),
  period_kind: z.enum(['WEEKLY', 'MONTHLY']),
  trigger_kind: z.enum(['SCHEDULED', 'MANUAL', 'TEST']),
  period_start: z.string(),
  period_end: z.string(),
  sent: z.coerce.number(),
  pending: z.coerce.number(),
  failed: z.coerce.number(),
  errors: z.array(z.string().nullable()).default([]),
});
export type ReportEmailRun = z.infer<typeof runSchema>;

const settingsSchema = z.object({
  can_edit: z.boolean(),
  weekly_enabled: z.boolean(),
  monthly_enabled: z.boolean(),
  version: z.coerce.number(),
  roles: z
    .array(
      z.object({
        role_key: z.string(),
        name: z.string(),
        selected: z.boolean(),
        people: z.coerce.number(),
      }),
    )
    .nullable()
    .transform((roles) => roles ?? []),
  recipients: z.coerce.number(),
  next_weekly: z.string(),
  next_monthly: z.string(),
  runs: z.array(runSchema),
});
export type ReportEmailSettings = z.infer<typeof settingsSchema>;

export const reportEmailSettingsKey = ['report-email-settings'] as const;

export async function fetchReportEmailSettings(signal?: AbortSignal) {
  return settingsSchema.parse(
    await readRpc(createClient().rpc('get_report_email_settings'), signal),
  );
}

async function write<T>(name: string, args: Record<string, unknown>, schema: z.ZodType<T>) {
  const { data, error } = await createClient().rpc(name, args);
  if (error) throw new Error(error.message);
  return schema.parse(data);
}

export function saveReportEmailSettings(input: {
  weekly: boolean;
  monthly: boolean;
  roles: string[];
  version: number;
}) {
  return write(
    'set_report_email_settings',
    {
      target_weekly: input.weekly,
      target_monthly: input.monthly,
      target_roles: input.roles,
      target_version: input.version || null,
    },
    z.object({ version: z.coerce.number() }),
  );
}

export function previewReportEmail(period: ReportEmailPeriod, roleKey: string) {
  return write(
    'preview_report_email',
    { target_period_kind: period, target_role_key: roleKey },
    z.object({ subject: z.string(), html: z.string(), person: z.string().nullable() }),
  );
}

export function sendReportEmailTest(period: ReportEmailPeriod, roleKey: string) {
  return write(
    'send_report_email_test',
    { target_period_kind: period, target_role_key: roleKey },
    z.object({ email: z.string() }),
  );
}

export function sendReportEmailsNow(period: ReportEmailPeriod) {
  return write(
    'send_report_emails_now',
    { target_period_kind: period },
    z.object({ recipients: z.coerce.number() }),
  );
}

const messages: Record<string, string> = {
  REPORT_EMAIL_CLIENT_ADMIN_ONLY: 'Only a Client Admin can change or send these reports.',
  REPORT_EMAIL_NOT_ALLOWED: 'Your role cannot see report emails.',
  REPORT_EMAIL_SETTINGS_CHANGED: 'Someone else changed these settings. Refresh and try again.',
  REPORT_EMAIL_NOBODY_HAS_ROLE: 'Nobody holds that role yet, so there is no report to show.',
  REPORT_EMAIL_NO_ADDRESS: 'Your profile has no email address to send the test to.',
  REPORT_EMAIL_TEST_LIMIT: 'You have sent 10 tests in the last hour. Try again later.',
  REPORT_EMAIL_SENT_RECENTLY:
    'Reports went out less than 10 minutes ago. Wait before sending again.',
  REPORT_EMAIL_NO_RECIPIENTS: 'Nobody in the chosen roles has an email address yet.',
};

export function reportEmailMessage(error: unknown) {
  const raw = error instanceof Error ? error.message : '';
  const code = Object.keys(messages).find((key) => raw.includes(key));
  return code ? messages[code] : 'Something went wrong. Try again.';
}

/** Why sends failed, in words. */
export const reportEmailErrorLabels: Record<string, string> = {
  RECIPIENT_INVALID: 'address not valid',
  BREVO_UNREACHABLE: 'email service unreachable',
  BREVO_RATE_LIMITED: 'email service busy',
  BREVO_REJECTED: 'email service refused it',
  SEND_TIMED_OUT: 'timed out',
  REPORT_ROLE_NOT_SUPPORTED: 'role has no report',
};
