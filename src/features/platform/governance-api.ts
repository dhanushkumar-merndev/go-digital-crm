import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';

/** Keyset cursor for the high-volume platform logs: newest first by (created_at, id). */
export type LogCursor = { created_at: string; id: number };

function splitPage<T extends { created_at: string; id: number }>(rows: T[], pageSize: number) {
  const hasMore = rows.length > pageSize;
  const page = hasMore ? rows.slice(0, pageSize) : rows;
  const last = page[page.length - 1];
  return {
    rows: page,
    nextCursor: hasMore && last ? { created_at: last.created_at, id: last.id } : null,
  };
}

// ---------------------------------------------------------------------------------------
// Security
// ---------------------------------------------------------------------------------------

const securityRowSchema = z.object({
  id: z.coerce.number(),
  created_at: z.string(),
  action: z.string(),
  resource_type: z.string(),
  organization_id: z.uuid().nullable(),
  organization_name: z.string().nullable(),
  actor_name: z.string().nullable(),
  actor_email: z.string().nullable(),
  risk: z.enum(['HIGH', 'MEDIUM', 'LOW']),
  metadata: z.record(z.string(), z.unknown()),
});
const securityPageSchema = z.object({
  kpis: z.object({
    platform_admins: z.coerce.number(),
    privileged_users: z.coerce.number(),
    privileged_mfa_enrolled: z.coerce.number(),
    failed_logins_24h: z.coerce.number(),
    failed_mfa_24h: z.coerce.number(),
    locked_now: z.coerce.number(),
    suspicious_subjects: z.coerce.number(),
  }),
  daily: z.array(
    z.object({ name: z.string(), value: z.coerce.number(), secondary: z.coerce.number() }),
  ),
  rows: z.array(securityRowSchema),
  page_size: z.coerce.number(),
});
export type SecurityEventRow = z.infer<typeof securityRowSchema>;

export const securityActions = [
  'security.login_failed',
  'security.mfa_failed',
  'security.login_locked',
  'security.login_unlocked',
] as const;

export async function fetchPlatformSecurity(
  input: {
    action: string | null;
    from: string | null;
    to: string | null;
    cursor: LogCursor | null;
    pageSize: 25 | 50 | 100;
  },
  signal?: AbortSignal,
) {
  const request = createClient().rpc('get_platform_security_page', {
    target_action: input.action,
    target_from: input.from,
    target_to: input.to,
    cursor_created_at: input.cursor?.created_at ?? null,
    cursor_id: input.cursor?.id ?? null,
    target_page_size: input.pageSize,
  });
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  const parsed = securityPageSchema.parse(data);
  return { ...parsed, ...splitPage(parsed.rows, parsed.page_size) };
}

// ---------------------------------------------------------------------------------------
// Audit
// ---------------------------------------------------------------------------------------

const auditRowSchema = z.object({
  id: z.coerce.number(),
  created_at: z.string(),
  organization_id: z.uuid().nullable(),
  organization_name: z.string().nullable(),
  actor_id: z.uuid().nullable(),
  actor_name: z.string().nullable(),
  actor_role: z.string().nullable(),
  action: z.string(),
  resource_type: z.string(),
  resource_id: z.string().nullable(),
  support_session_id: z.string().nullable(),
  result: z.enum(['SUCCESS', 'FAILURE']),
});
const auditPageSchema = z.object({
  rows: z.array(auditRowSchema),
  page_size: z.coerce.number(),
});
export type PlatformAuditRow = z.infer<typeof auditRowSchema>;

export type AuditFilters = {
  organizationId: string | null;
  scope: 'ALL' | 'PLATFORM' | 'DEALERSHIP';
  action: string;
  resource: string;
  actor: string;
  from: string | null;
  to: string | null;
};

export async function fetchPlatformAudit(
  input: AuditFilters & { cursor: LogCursor | null; pageSize: 25 | 50 | 100 },
  signal?: AbortSignal,
) {
  const request = createClient().rpc('get_platform_audit_page', {
    target_organization_id: input.organizationId,
    target_scope: input.scope,
    target_action: input.action.trim().slice(0, 80) || null,
    target_resource: input.resource.trim().slice(0, 80) || null,
    target_actor: input.actor.trim().slice(0, 80) || null,
    target_from: input.from,
    target_to: input.to,
    cursor_created_at: input.cursor?.created_at ?? null,
    cursor_id: input.cursor?.id ?? null,
    target_page_size: input.pageSize,
  });
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  const parsed = auditPageSchema.parse(data);
  return splitPage(parsed.rows, parsed.page_size);
}

const auditEventSchema = z.object({
  id: z.coerce.number(),
  created_at: z.string(),
  organization_id: z.uuid().nullable(),
  organization_name: z.string().nullable(),
  actor_id: z.uuid().nullable(),
  actor_name: z.string().nullable(),
  actor_email: z.string().nullable(),
  action: z.string(),
  resource_type: z.string(),
  resource_id: z.string().nullable(),
  branch_id: z.uuid().nullable(),
  request_id: z.uuid().nullable(),
  ip_hash: z.string().nullable(),
  metadata: z.record(z.string(), z.unknown()),
  support_request_id: z.uuid().nullable(),
});
export type PlatformAuditEvent = z.infer<typeof auditEventSchema>;

export async function fetchPlatformAuditEvent(id: number, signal?: AbortSignal) {
  const request = createClient().rpc('get_platform_audit_event', { target_id: id });
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return auditEventSchema.parse(data);
}

// ---------------------------------------------------------------------------------------
// Retention
// ---------------------------------------------------------------------------------------

const retentionDetailSchema = z.object({
  request: z.object({
    id: z.uuid(),
    organization_id: z.uuid(),
    organization_name: z.string().nullable(),
    organization_status: z.string().nullable(),
    resource_type: z.string(),
    status: z.string(),
    reason: z.string(),
    created_at: z.string(),
    purge_after: z.string().nullable(),
    original_status: z.string().nullable(),
    requested_by: z.string().nullable(),
    approved_by: z.string().nullable(),
    approved_at: z.string().nullable(),
    legal_hold: z.boolean(),
    legal_hold_reason: z.string().nullable(),
    legal_hold_at: z.string().nullable(),
    restored_by: z.string().nullable(),
    restored_at: z.string().nullable(),
  }),
  manifests: z.array(
    z.object({
      id: z.uuid(),
      status: z.string(),
      disposition: z.string(),
      planned_objects: z.coerce.number(),
      deleted_objects: z.coerce.number(),
      planned_auth_identities: z.coerce.number(),
      deleted_auth_identities: z.coerce.number(),
      planned_external_connections: z.coerce.number(),
      current_table: z.string().nullable(),
      deleted_row_counts: z.record(z.string(), z.unknown()),
      final_checksum: z.string().nullable(),
      failed_objects: z.coerce.number(),
    }),
  ),
  jobs: z.array(
    z.object({
      id: z.uuid(),
      status: z.string(),
      attempts: z.coerce.number(),
      started_at: z.string().nullable(),
      completed_at: z.string().nullable(),
      next_attempt_at: z.string().nullable(),
      last_error_code: z.string().nullable(),
      created_at: z.string(),
    }),
  ),
  events: z.array(
    z.object({
      id: z.coerce.number(),
      created_at: z.string(),
      action: z.string(),
      actor_name: z.string(),
    }),
  ),
});
export type RetentionDetail = z.infer<typeof retentionDetailSchema>;

export async function fetchRetentionDetail(requestId: string, signal?: AbortSignal) {
  const request = createClient().rpc('get_platform_retention_detail', {
    target_request_id: requestId,
  });
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return retentionDetailSchema.parse(data);
}
