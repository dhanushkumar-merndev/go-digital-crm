import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';

const number = z.coerce.number();
async function call<T>(
  name: string,
  args: Record<string, unknown>,
  schema: z.ZodType<T>,
  signal?: AbortSignal,
) {
  const request = createClient().rpc(name, args);
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return schema.parse(data);
}

const limitsSchema = z.object({
  discount_over: number.nullable(),
  cancel_over: number.nullable(),
  version: number,
});
export type OwnerLimits = z.infer<typeof limitsSchema>;
export const fetchOwnerLimits = (signal?: AbortSignal) =>
  call('get_owner_limits', {}, limitsSchema, signal);
export const saveOwnerLimits = (limits: OwnerLimits) =>
  call(
    'save_owner_limits',
    {
      target_discount_over: limits.discount_over,
      target_cancel_over: limits.cancel_over,
      target_expected_version: limits.version,
    },
    limitsSchema,
  );

const questionSchema = z.object({
  id: z.uuid(),
  topic: z.string(),
  question: z.string(),
  answer: z.string().nullable(),
  asked_at: z.string(),
  answered_at: z.string().nullable(),
  branch: z.string().nullable(),
  asked_by: z.string().nullable(),
  asked_to: z.string().nullable(),
  mine_to_answer: z.boolean(),
});
export type OwnerQuestion = z.infer<typeof questionSchema>;
export const fetchAnswerers = (branchId: string | null, signal?: AbortSignal) =>
  call(
    'get_owner_answerers',
    { target_branch_id: branchId },
    z.array(z.object({ id: z.uuid(), name: z.string(), role: z.string() })),
    signal,
  );
export const askQuestion = (input: {
  topic: string;
  question: string;
  userId: string;
  branchId: string | null;
}) =>
  call(
    'ask_owner_question',
    {
      target_topic: input.topic,
      target_question: input.question,
      target_user_id: input.userId,
      target_branch_id: input.branchId,
    },
    questionSchema,
  );
export const fetchQuestion = (id: string, signal?: AbortSignal) =>
  call('get_owner_question', { target_question_id: id }, questionSchema.nullable(), signal);
export const answerQuestion = (id: string, answer: string) =>
  call('answer_owner_question', { target_question_id: id, target_answer: answer }, questionSchema);
export const fetchQuestions = (
  status: 'ALL' | 'WAITING' | 'ANSWERED',
  page: number,
  signal?: AbortSignal,
) =>
  call(
    'get_owner_questions',
    { target_status: status, target_page: page },
    z.object({ total: number, waiting: number, rows: z.array(questionSchema) }),
    signal,
  );

export type GoalMetric = 'BOOKINGS' | 'DELIVERIES' | 'VALUE';
const goalsSchema = z.object({
  metric: z.enum(['BOOKINGS', 'DELIVERIES', 'VALUE']),
  year: number,
  today: z.string(),
  branches: z.array(
    z.object({
      branch_id: z.uuid(),
      name: z.string(),
      months: z.array(z.object({ month: z.string(), goal: number.nullable(), actual: number })),
    }),
  ),
});
export type OwnerGoals = z.infer<typeof goalsSchema>;
export const fetchGoals = (metric: GoalMetric, year: number, signal?: AbortSignal) =>
  call('get_owner_goals', { target_metric: metric, target_year: year }, goalsSchema, signal);
export const saveGoals = (
  metric: GoalMetric,
  year: number,
  branchId: string,
  months: Array<number | null>,
) =>
  call(
    'save_owner_goals',
    {
      target_metric: metric,
      target_year: year,
      target_branch_id: branchId,
      target_months: months,
    },
    goalsSchema,
  );

const alertsSchema = z.object({
  stock_days: number.nullable(),
  bookings_drop: number.nullable(),
  review_stars: number.nullable(),
  low_credits: z.boolean(),
  alert_email: z.boolean(),
  daily_hour: number.nullable(),
  version: number,
});
export type OwnerAlerts = z.infer<typeof alertsSchema>;
export const fetchAlerts = (signal?: AbortSignal) =>
  call('get_owner_alert_settings', {}, alertsSchema, signal);
export const saveAlerts = ({ version, ...settings }: OwnerAlerts) =>
  call(
    'save_owner_alert_settings',
    { target_settings: settings, target_expected_version: version },
    alertsSchema,
  );
export const fetchDailyPreview = (signal?: AbortSignal) =>
  call('get_owner_daily_preview', {}, z.object({ subject: z.string(), html: z.string() }), signal);

const aiPages = z.string().nullable();
const aiItem = z.object({ text: z.string(), page: aiPages });
const aiSaved = <T extends z.ZodType>(answer: T) =>
  z.object({
    id: z.uuid(),
    question: z.string().nullable(),
    answer,
    from: z.string(),
    to: z.string(),
    branch: z.string().nullable(),
    created_at: z.string(),
  });
const summarySchema = aiSaved(
  z.object({
    headline: z.string().nullable(),
    good: z.array(aiItem),
    watch: z.array(aiItem),
    act: z.array(aiItem),
  }),
);
const answerSchema = aiSaved(
  aiItem.extend({
    chart: z
      .object({
        title: z.string(),
        bars: z.array(z.object({ label: z.string(), value: z.number() })),
      })
      .nullish(),
  }),
);
export type OwnerAiSummary = z.infer<typeof summarySchema>;
export type OwnerAiAnswer = z.infer<typeof answerSchema>;
const aiList = <T extends z.ZodType>(row: T) => z.object({ total: number, rows: z.array(row) });
export const fetchAiSummaries = (page: number, signal?: AbortSignal) =>
  call(
    'get_owner_ai_answers',
    { target_kind: 'SUMMARY', target_page: page },
    aiList(summarySchema),
    signal,
  );
export const fetchAiAnswers = (page: number, signal?: AbortSignal) =>
  call(
    'get_owner_ai_answers',
    { target_kind: 'QUESTION', target_page: page },
    aiList(answerSchema),
    signal,
  );

/** Runs the AI. The message of a failure is written for the owner and can be shown as it is. */
export async function askOwnerAi(input: {
  kind: 'SUMMARY' | 'QUESTION';
  question?: string;
  from: string;
  to: string;
  branchId: string | null;
}) {
  const { data, error } = await createClient().functions.invoke<{
    ok?: boolean;
    error?: { message?: string } | null;
  }>('owner-ai', {
    body: {
      kind: input.kind,
      question: input.question,
      from: input.from,
      to: input.to,
      branch_id: input.branchId,
      request_id: crypto.randomUUID(),
    },
  });
  if (error || !data?.ok) {
    const context = (error as { context?: Response } | null)?.context;
    const body = context ? await context.json().catch(() => null) : data;
    throw new Error(
      body?.error?.message ?? 'AI could not write this just now. No Credits were used.',
    );
  }
}

const securitySchema = z.object({
  people: number,
  signed_in_week: number,
  code_on: z.boolean(),
  with_code: number,
  locked: z.array(z.string()),
  unused: z.array(z.string()),
  failures: z.array(z.object({ day: z.string(), count: number })),
  failed_people: z.array(z.object({ name: z.string(), count: number })),
  changes: z.array(
    z.object({
      id: z.union([z.string(), z.number()]),
      action: z.string(),
      who: z.string().nullable(),
      at: z.string(),
    }),
  ),
});
export const fetchOwnerSecurity = (signal?: AbortSignal) =>
  call('get_owner_security', {}, securitySchema, signal);
