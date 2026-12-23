import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';

export const automationEvents = {
  LEAD_CREATED: 'A new lead arrives',
  LEAD_STAGE_CHANGED: 'A lead moves to a stage',
  LEAD_TEMPERATURE_CHANGED: "A lead's temperature changes",
  TEST_DRIVE_COMPLETED: 'A test drive is completed',
  QUOTATION_SENT: 'A quotation is sent',
  BOOKING_CONFIRMED: 'A booking is confirmed',
  VEHICLE_DELIVERED: 'A vehicle is delivered',
} as const;
export type AutomationEvent = keyof typeof automationEvents;

export const automationStages = [
  'New',
  'Contacted',
  'Qualified',
  'Appointment Scheduled',
  'Transferred to Sales',
  'Lost',
] as const;
export const automationTemperatures = {
  HOT: 'Hot',
  WARM: 'Warm',
  COLD: 'Cold',
  DORMANT: 'Do not disturb',
} as const;
export const automationSources = [
  'Facebook',
  'Instagram',
  'Google Ads',
  'Website',
  'WhatsApp Business',
  'CarWale',
  'CarDekho',
  'Justdial',
  'IndiaMART',
  'Manual',
  'Walk-in',
  'Tele-in',
  'Other',
] as const;

export const automationActionNames = {
  FOLLOWUP: 'Create a follow-up',
  TASK: 'Create a task',
  NOTIFY: 'Send a notification',
} as const;
export type AutomationActionType = keyof typeof automationActionNames;

export const automationDueOptions = [
  [15, '15 minutes later'],
  [30, '30 minutes later'],
  [60, '1 hour later'],
  [240, '4 hours later'],
  [1440, '1 day later'],
  [2880, '2 days later'],
  [4320, '3 days later'],
  [10080, '1 week later'],
  [43200, '30 days later'],
] as const;

export function dueLabel(minutes: number) {
  return (
    automationDueOptions.find(([value]) => value === minutes)?.[1] ?? `${minutes} minutes later`
  );
}

/** Only these roles have a page where a task or follow-up would show up. */
export const workRoles: Record<'TASK' | 'FOLLOWUP', readonly string[]> = {
  TASK: ['telecaller_bdc', 'sales_consultant'],
  FOLLOWUP: ['telecaller_bdc', 'sales_consultant', 'team_manager'],
};

const actionSchema = z.object({
  type: z.enum(['FOLLOWUP', 'TASK', 'NOTIFY']),
  text: z.string(),
  give_to: z.enum(['OWNER', 'MANAGER', 'ROLE']),
  role_key: z.string().optional(),
  due_minutes: z.number().optional(),
  priority: z.string().optional(),
});
export type AutomationAction = z.infer<typeof actionSchema>;

const ruleSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  event_type: z.string(),
  enabled: z.boolean(),
  needs_setup: z.boolean(),
  version: z.coerce.number(),
  branch_id: z.string().nullable(),
  branch_name: z.string().nullable(),
  conditions: z.object({
    sources: z.array(z.string()).default([]),
    stages: z.array(z.string()).default([]),
    temperatures: z.array(z.string()).default([]),
  }),
  actions: z.array(actionSchema),
  old_text: z.string().nullable(),
  can_edit: z.boolean(),
  updated_at: z.string(),
  updated_by_name: z.string().nullable(),
  runs_30d: z.number(),
  failed_30d: z.number(),
  skipped_30d: z.number(),
  last_run_at: z.string().nullable(),
  last_status: z.string().nullable(),
});
export type AutomationRule = z.infer<typeof ruleSchema>;

const workspaceSchema = z.object({
  records: z.array(ruleSchema),
  total: z.number(),
  kpis: z.object({
    on: z.number(),
    off: z.number(),
    needs_setup: z.number(),
    runs_30d: z.number(),
    failed_7d: z.number(),
    skipped_7d: z.number(),
  }),
  can_use_all_branches: z.boolean(),
  branches: z.array(z.object({ id: z.string(), name: z.string() })),
  roles: z.array(z.object({ key: z.string(), name: z.string() })),
});
export type AutomationOptions = Pick<
  z.infer<typeof workspaceSchema>,
  'can_use_all_branches' | 'branches' | 'roles'
>;

const detailSchema = z.object({
  rule: ruleSchema,
  total: z.number(),
  runs: z.array(
    z.object({
      id: z.string(),
      status: z.string(),
      started_at: z.string(),
      customer_name: z.string().nullable(),
      branch_name: z.string().nullable(),
      problem: z.string().nullable(),
      done: z.array(
        z.object({ type: z.string(), people: z.array(z.string()).nullable().default([]) }),
      ),
    }),
  ),
});
export type AutomationRun = z.infer<typeof detailSchema>['runs'][number];

const testSchema = z.object({
  total: z.number(),
  capped: z.boolean(),
  samples: z.array(
    z.object({
      customer_name: z.string(),
      occurred_at: z.string(),
      branch_name: z.string().nullable(),
      actions: z.array(z.object({ type: z.string(), people: z.array(z.string()) })),
    }),
  ),
});
export type AutomationTest = z.infer<typeof testSchema>;

export type AutomationStatusFilter = 'ALL' | 'ON' | 'OFF' | 'NEEDS_SETUP';

export type AutomationPayload = {
  name: string;
  event_type: AutomationEvent;
  branch_id: string | null;
  conditions: AutomationRule['conditions'];
  actions: AutomationAction[];
};

export const automationKey = ['admin-automations'] as const;

export async function fetchAutomations(
  query: { page: number; pageSize: number; search: string; status: AutomationStatusFilter },
  signal?: AbortSignal,
) {
  const request = createClient().rpc('get_admin_automations', {
    target_search: query.search.trim().slice(0, 80) || null,
    target_status: query.status,
    target_page: query.page,
    target_page_size: query.pageSize,
  });
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return workspaceSchema.parse(data);
}

export async function fetchAutomation(
  ruleId: string,
  page: number,
  pageSize: number,
  signal?: AbortSignal,
) {
  const request = createClient().rpc('get_admin_automation', {
    target_rule_id: ruleId,
    target_page: page,
    target_page_size: pageSize,
  });
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return detailSchema.parse(data);
}

export async function saveAutomation(input: {
  rule: { id: string; version: number } | null;
  payload: AutomationPayload;
  enabled: boolean;
  requestId: string;
}) {
  const { error } = await createClient().rpc('save_admin_automation', {
    target_rule_id: input.rule?.id ?? null,
    target_expected_version: input.rule?.version ?? null,
    target_payload: input.payload,
    target_enabled: input.enabled,
    target_request_id: input.requestId,
  });
  if (error) throw error;
}

export async function setAutomationState(input: {
  id: string;
  version: number;
  state: 'ON' | 'OFF' | 'DELETED';
}) {
  const { error } = await createClient().rpc('set_admin_automation_state', {
    target_rule_id: input.id,
    target_expected_version: input.version,
    target_state: input.state,
  });
  if (error) throw error;
}

export async function testAutomation(payload: AutomationPayload) {
  const { data, error } = await createClient().rpc('test_admin_automation', {
    target_payload: payload,
  });
  if (error) throw error;
  return testSchema.parse(data);
}

export const automationErrors: Record<string, string> = {
  AUTOMATION_RULE_CHANGED: 'Someone else changed this rule. Close this and open it again.',
  AUTOMATION_RULE_NOT_FOUND: 'This rule was deleted.',
  AUTOMATION_NEEDS_SETUP: 'Set this rule up again before switching it on.',
  AUTOMATION_MANAGE_PERMISSION_REQUIRED: 'You do not have permission to change automation rules.',
  ALL_BRANCHES_REQUIRED: 'Only an all-branches admin can change a rule for every branch.',
  BRANCH_NOT_IN_SCOPE: 'You can only make rules for your own branches.',
  INVALID_AUTOMATION_NAME: 'Give the rule a name of 2 to 120 characters.',
  INVALID_AUTOMATION_ACTIONS: 'Each action needs a text of 3 to 160 characters.',
  AUTOMATION_TASK_NEEDS_TASK_PAGE: 'That role has no page where this work would show up.',
};

const problems: Record<string, string> = {
  HOURLY_LIMIT: 'Skipped: the rule reached 200 runs in an hour',
  NO_OWNER: 'The record had no owner who could take it',
  NOBODY_FOUND: 'Nobody in that role or team could take it',
};

export function automationProblem(code: string) {
  return problems[code] ?? 'One action could not be done';
}

/** "Lead source is Website or CarWale; lead is Hot" */
export function conditionText(rule: Pick<AutomationRule, 'conditions' | 'event_type'>) {
  const { sources, stages, temperatures } = rule.conditions;
  const parts: string[] = [];
  if (stages.length)
    parts.push(
      `${rule.event_type === 'LEAD_STAGE_CHANGED' ? 'moves to' : 'stage is'} ${stages.join(' or ')}`,
    );
  if (temperatures.length)
    parts.push(
      `${rule.event_type === 'LEAD_TEMPERATURE_CHANGED' ? 'becomes' : 'lead is'} ${temperatures
        .map(
          (value) => automationTemperatures[value as keyof typeof automationTemperatures] ?? value,
        )
        .join(' or ')}`,
    );
  if (sources.length) parts.push(`source is ${sources.join(' or ')}`);
  const text = parts.join('; ');
  return text ? text[0].toUpperCase() + text.slice(1) : 'Every time';
}

export function actionText(action: AutomationAction, roles: AutomationOptions['roles'] = []) {
  const who =
    action.give_to === 'OWNER'
      ? 'the owner'
      : action.give_to === 'MANAGER'
        ? 'the team manager'
        : (roles.find((role) => role.key === action.role_key)?.name ??
          (action.role_key ?? '').replaceAll('_', ' '));
  const what = { FOLLOWUP: 'Follow-up', TASK: 'Task', NOTIFY: 'Notification' }[action.type];
  return `${what} for ${who}${action.due_minutes ? `, ${dueLabel(action.due_minutes)}` : ''}`;
}
