import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';

export const approverRoleLabels: Record<string, string> = {
  sales_consultant: 'Sales Consultant',
  team_manager: 'Team Manager',
  showroom_manager: 'Sales Manager',
  gm_sales: 'GM',
  client_admin: 'Client Admin',
  business_owner: 'Business Owner',
};
export const approverLabel = (role: string | null | undefined) =>
  approverRoleLabels[role ?? ''] ?? 'a manager';

export type ActionApprovalType = 'BOOKING_CANCELLATION' | 'LEAD_TRANSFER';

const changeSchema = z.object({
  reason: z.string(),
  label: z.string(),
  customer: z.string().nullish(),
  kind: z.enum(['ASSIGN', 'MOVE', 'TAKE_BACK']).nullish(),
  from_name: z.string().nullish(),
  to_name: z.string().nullish(),
});
export type ActionChange = z.infer<typeof changeSchema>;

/** The person's own words for what will happen if it is approved. */
export function actionSummary(type: ActionApprovalType, change: ActionChange) {
  if (type === 'BOOKING_CANCELLATION') return `Cancel booking ${change.label}`;
  return `Move the lead from ${change.from_name ?? 'its owner'} to ${change.to_name ?? 'someone else'}`;
}

type TransferChange =
  | { kind: 'ASSIGN'; user_id: string; assignment_kind: 'FRESH' | 'QUALIFIED'; reason: string }
  | { kind: 'MOVE'; user_id: string; reason: string }
  | { kind: 'TAKE_BACK'; reason: string };

/**
 * An action the approval rules hold back is sent for approval by the same button. Returns the
 * role that has to approve it; any other error is thrown on as it was.
 */
export async function askApprovalFor(
  cause: unknown,
  request:
    | { type: 'BOOKING_CANCELLATION'; id: string; change: { reason: string } }
    | { type: 'LEAD_TRANSFER'; id: string; change: TransferChange },
): Promise<string> {
  const code = (cause as { message?: string } | null)?.message;
  if (code !== 'BOOKING_CANCEL_APPROVAL_REQUIRED' && code !== 'LEAD_TRANSFER_APPROVAL_REQUIRED')
    throw cause;
  const { data, error } = await createClient().rpc('request_action_approval', {
    target_type: request.type,
    target_id: request.id,
    target_change: request.change,
  });
  if (error) throw error;
  return approverLabel(z.object({ approver_role: z.string() }).parse(data).approver_role);
}

export const approvalRequestErrors: Record<string, string> = {
  APPROVAL_ALREADY_REQUESTED: 'A request for this is already waiting for approval.',
  APPROVAL_REASON_REQUIRED: 'This needs approval. Write a reason for the approver.',
  APPROVAL_NOT_POSSIBLE: 'This can no longer be changed. Refresh and check the record.',
};

export const approvalSentToast = (role: string) =>
  ({
    type: 'success',
    title: `Sent to the ${role} for approval`,
    description: 'Nothing changes until it is approved. You will get a notification.',
  }) as const;

const pendingSchema = z
  .object({
    id: z.uuid(),
    type: z.enum(['BOOKING_CANCELLATION', 'LEAD_TRANSFER']),
    change: changeSchema,
    requested_at: z.string(),
    requested_by: z.string().nullable(),
    mine: z.boolean(),
    approver_role: z.string().nullable(),
  })
  .nullable();

export const actionApprovalsKey = ['action-approvals'] as const;

export async function fetchPendingApproval(
  resourceType: 'booking' | 'lead',
  id: string,
  signal: AbortSignal,
) {
  const { data, error } = await createClient()
    .rpc('get_pending_action_approval', { target_resource_type: resourceType, target_id: id })
    .abortSignal(signal);
  if (error) throw error;
  return pendingSchema.parse(data);
}

export async function withdrawApproval(id: string) {
  const { error } = await createClient().rpc('withdraw_action_approval', {
    target_approval_id: id,
  });
  if (error) throw error;
}

const pageSchema = z.object({
  total: z.coerce.number(),
  records: z.array(
    z.object({
      id: z.uuid(),
      type: z.enum(['BOOKING_CANCELLATION', 'LEAD_TRANSFER']),
      resource_id: z.uuid(),
      change: changeSchema,
      branch_name: z.string().nullable(),
      status: z.string(),
      requested_by: z.string().nullable(),
      requested_at: z.string(),
      decided_by: z.string().nullable(),
      decided_at: z.string().nullable(),
      comment: z.string().nullable(),
      approver_role: z.string().nullable(),
      can_decide: z.boolean(),
    }),
  ),
});
export type ActionApproval = z.infer<typeof pageSchema>['records'][number];

export async function fetchActionApprovals(
  status: 'PENDING' | 'DECIDED',
  page: number,
  pageSize: number,
  signal: AbortSignal,
) {
  const { data, error } = await createClient()
    .rpc('get_action_approvals', {
      target_status: status,
      page_number: page,
      page_size: pageSize,
    })
    .abortSignal(signal);
  if (error) throw error;
  return pageSchema.parse(data);
}

export async function decideActionApproval(
  id: string,
  decision: 'APPROVED' | 'REJECTED',
  comment: string,
) {
  const { error } = await createClient().rpc('decide_action_approval', {
    target_approval_id: id,
    target_decision: decision,
    target_comment: comment || null,
  });
  if (error) throw error;
}

const needsSchema = z.record(
  z.string(),
  z.object({ approver_role: z.string().nullable(), can_approve: z.boolean() }),
);

/** Which role each waiting discount needs, and whether this person may approve it. */
export async function fetchDiscountNeeds(quotationIds: string[], signal: AbortSignal) {
  const { data, error } = await createClient()
    .rpc('get_discount_approval_needs', { target_quotation_ids: quotationIds })
    .abortSignal(signal);
  if (error) throw error;
  return needsSchema.parse(data);
}
