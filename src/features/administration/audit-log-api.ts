import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';

export const auditResults = ['ALL', 'SUCCESS', 'FAILED'] as const;
export type AuditResult = (typeof auditResults)[number];
export const auditPageSizes = [25, 50, 100] as const;
export type AuditPageSize = (typeof auditPageSizes)[number];

/** Action prefixes worth filtering by; the server accepts any module text. */
export const auditModules = [
  'lead',
  'customer',
  'user',
  'tenant_user',
  'role',
  'security',
  'branch',
  'team',
  'custom_field',
  'module',
  'ai',
  'integration',
  'approval',
  'support_session',
  'booking',
  'quotation',
  'report',
] as const;

const auditLogIdSchema = z.union([
  z.string().regex(/^[1-9]\d*$/),
  z
    .number()
    .int()
    .positive()
    .refine(Number.isSafeInteger, 'Audit log identity exceeds the safe integer range')
    .transform(String),
]);

const auditLogSchema = z.object({
  id: auditLogIdSchema,
  created_at: z.string(),
  action: z.string(),
  module: z.string(),
  result: z.enum(['SUCCESS', 'FAILED']),
  resource_type: z.string(),
  resource_id: z.string().nullable(),
  actor_id: z.uuid().nullable(),
  actor_name: z.string().nullable(),
  actor_role: z.string().nullable(),
  branch_id: z.uuid().nullable(),
  branch_name: z.string().nullable(),
  support_session_id: z.string().nullable(),
  metadata: z.record(z.string(), z.unknown()),
});
const pageSchema = z.object({
  rows: z.array(auditLogSchema),
  has_more: z.boolean(),
  next_cursor: z.object({ created_at: z.string(), id: auditLogIdSchema }).nullable(),
});
const eventSchema = auditLogSchema.extend({
  actor_email: z.string().nullable(),
  request_id: z.string().nullable(),
  ip_recorded: z.boolean(),
});

export type AuditLogRecord = z.infer<typeof auditLogSchema>;
export type AuditLogEvent = z.infer<typeof eventSchema>;
export type AuditLogCursor = { created_at: string; id: string };
export type AuditLogFilters = {
  action: string;
  resource: string;
  actor: string;
  module: string;
  result: AuditResult;
  branchId: string;
  from: string;
  to: string;
};

/** A yyyy-mm-dd date as the start of that day in India; `to` is exclusive, so add a day. */
function dayStart(value: string, addDays = 0) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(`${value}T00:00:00+05:30`);
  if (Number.isNaN(date.getTime())) return null;
  date.setUTCDate(date.getUTCDate() + addDays);
  return date.toISOString();
}

/**
 * One page of the dealership's audit trail (§54.6 §56-57), newest first, keyset on
 * (created_at, id). The server applies audit.view and branch scope once per request.
 */
export async function fetchAuditLogPage(input: {
  cursor: AuditLogCursor | null;
  filters: AuditLogFilters;
  pageSize: AuditPageSize;
  signal?: AbortSignal;
}) {
  const { filters } = input;
  const request = createClient().rpc('get_tenant_audit_page', {
    target_action: filters.action.trim().slice(0, 80),
    target_resource: filters.resource.trim().slice(0, 80),
    target_actor_search: filters.actor.trim().slice(0, 80),
    target_module: filters.module,
    target_result: filters.result,
    target_branch_id: filters.branchId || null,
    target_from: dayStart(filters.from),
    target_to: dayStart(filters.to, 1),
    cursor_created_at: input.cursor?.created_at ?? null,
    cursor_id: input.cursor ? Number(input.cursor.id) : null,
    page_limit: input.pageSize,
  });
  const { data, error } = await (input.signal ? request.abortSignal(input.signal) : request);
  if (error) throw error;
  return pageSchema.parse(data);
}

export async function fetchAuditLogEvent(id: string, signal?: AbortSignal) {
  const request = createClient().rpc('get_tenant_audit_event', { target_id: Number(id) });
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return eventSchema.parse(data);
}

/** Branches the viewer can see, for the branch filter. RLS limits the list to their scope. */
export async function fetchAuditBranches(signal?: AbortSignal) {
  const request = createClient()
    .from('branches')
    .select('id,name')
    .is('deleted_at', null)
    .order('name')
    .limit(200);
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return z.array(z.object({ id: z.uuid(), name: z.string() })).parse(data ?? []);
}
