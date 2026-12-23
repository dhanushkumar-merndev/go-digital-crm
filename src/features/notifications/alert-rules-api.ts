import { createClient } from '@/lib/supabase/client';
import { z } from 'zod';

export const alertRuleEvents = [
  { value: 'LEAD_CREATED', label: 'Lead created' },
  { value: 'LEAD_LOST', label: 'Lead marked Lost' },
  { value: 'BOOKING_CONFIRMED', label: 'Booking confirmed' },
  { value: 'BOOKING_CANCELLED', label: 'Booking cancelled' },
  { value: 'VEHICLE_DELIVERED', label: 'Vehicle delivered' },
  { value: 'TEST_DRIVE_COMPLETED', label: 'Test drive completed' },
  { value: 'COMPLAINT_OPENED', label: 'Complaint opened' },
] as const;

export const alertRuleSeverities = ['INFO', 'WARNING', 'CRITICAL'] as const;

const eventValues = alertRuleEvents.map((event) => event.value) as [
  (typeof alertRuleEvents)[number]['value'],
  ...(typeof alertRuleEvents)[number]['value'][],
];

export const alertRuleEventSchema = z.enum(eventValues);
export type AlertRuleEvent = z.infer<typeof alertRuleEventSchema>;
export type AlertRuleSeverity = (typeof alertRuleSeverities)[number];

const alertRuleSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  event_type: alertRuleEventSchema,
  branch_id: z.string().uuid().nullable(),
  branch_name: z.string().nullable(),
  severity: z.enum(alertRuleSeverities),
  notify_owner: z.boolean(),
  notify_owner_manager: z.boolean(),
  recipient_role_keys: z.array(z.string()),
  enabled: z.boolean(),
  activated_at: z.string().nullable(),
  updated_at: z.string(),
  version: z.number().int().positive(),
  sent_last_7_days: z.number().int().nonnegative(),
  /** False for a dealership-wide rule seen by an admin of one or selected branches. */
  can_edit: z.boolean().default(true),
});

const alertRulesWorkspaceSchema = z.object({
  rules: z.array(alertRuleSchema),
  can_use_all_branches: z.boolean().default(true),
  branches: z.array(z.object({ id: z.string().uuid(), name: z.string() })),
  roles: z.array(z.object({ key: z.string(), name: z.string() })),
});

export type AlertRule = z.infer<typeof alertRuleSchema>;
export type AlertRulesWorkspace = z.infer<typeof alertRulesWorkspaceSchema>;

export type AlertRuleInput = {
  name: string;
  event_type: AlertRuleEvent;
  branch_id: string | null;
  severity: AlertRuleSeverity;
  notify_owner: boolean;
  notify_owner_manager: boolean;
  recipient_role_keys: string[];
  enabled: boolean;
};

export const alertRulesKey = ['alert-rules'] as const;

export async function fetchAlertRules(signal?: AbortSignal) {
  const request = createClient().rpc('get_alert_rules');
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return alertRulesWorkspaceSchema.parse(data);
}

export async function saveAlertRule(input: {
  ruleId: string | null;
  version: number | null;
  rule: AlertRuleInput;
}) {
  const { data, error } = await createClient().rpc('save_alert_rule', {
    target_rule_id: input.ruleId,
    expected_version: input.version,
    target_rule: { ...input.rule, name: input.rule.name.trim() },
  });
  if (error) throw error;
  return alertRuleSchema.parse(data);
}

export async function deleteAlertRule(ruleId: string, version: number) {
  const { error } = await createClient().rpc('delete_alert_rule', {
    target_rule_id: ruleId,
    expected_version: version,
  });
  if (error) throw error;
}

export function alertRuleEventLabel(value: string) {
  return alertRuleEvents.find((event) => event.value === value)?.label ?? value;
}
