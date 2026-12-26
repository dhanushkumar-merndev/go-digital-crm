'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { SectionCard } from '@/components/shared/section-card';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { toast } from '@/components/ui/toast';
import {
  approvalRuleErrorMessage,
  approvalRulesKey,
  fetchApprovalRules,
  saveActionRule,
  type ActionRule,
} from './approval-rules-api';

const NOBODY = 'none';
const INHERIT = 'inherit';
const approvers = [
  { value: 'team_manager', label: 'Team Manager' },
  { value: 'showroom_manager', label: 'Sales Manager' },
  { value: 'gm_sales', label: 'GM' },
  { value: 'client_admin', label: 'Client Admin' },
];
const kinds: Array<{ type: ActionRule['type']; label: string }> = [
  { type: 'BOOKING_CANCELLATION', label: 'Cancel a booking' },
  { type: 'LEAD_TRANSFER', label: 'Move a lead to someone else' },
];

/** Who must approve a booking cancellation or a lead transfer, for all branches or one. */
export function ActionRulesCard() {
  const client = useQueryClient();
  const session = useWorkspaceSession();
  const queryKey = [...approvalRulesKey, ...workspaceQueryScope(session)];
  const data = useQuery({
    queryKey,
    queryFn: ({ signal }) => fetchApprovalRules(signal),
    staleTime: 60_000,
  }).data;
  const save = useMutation({
    meta: { toast: false },
    mutationFn: saveActionRule,
    onSuccess: () => toast.add({ type: 'success', title: 'Approval rule saved' }),
    onError: (error) => toast.add({ type: 'error', title: approvalRuleErrorMessage(error) }),
    onSettled: () => void client.invalidateQueries({ queryKey }),
  });
  if (!data) return null;
  const rows = [{ id: null, name: 'All branches' }, ...data.branches];
  return (
    <SectionCard
      title="Cancellations and transfers"
      description="People below the chosen role send a request instead. That role, or a higher one, approves it on their Approvals page."
      flush
    >
      <div className="overflow-x-auto">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Applies to</TableHead>
              {kinds.map((kind) => (
                <TableHead key={kind.type}>{kind.label}</TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((branch) => (
              <TableRow key={branch.id ?? 'all'}>
                <TableCell className="font-medium">{branch.name}</TableCell>
                {kinds.map((kind) => {
                  const rule = data.actions.find(
                    (item) => item.type === kind.type && item.branch_id === branch.id,
                  );
                  const empty = branch.id ? INHERIT : NOBODY;
                  return (
                    <TableCell key={kind.type}>
                      <Select
                        value={rule?.approver_role ?? empty}
                        disabled={!data.can_manage || save.isPending}
                        onValueChange={(next) =>
                          save.mutate({
                            type: kind.type,
                            branchId: branch.id,
                            approverRole: next === empty ? null : next,
                            expectedVersion: rule?.version ?? 0,
                          })
                        }
                      >
                        <SelectTrigger
                          className="w-56 [&>span]:truncate"
                          aria-label={`${kind.label}, ${branch.name}`}
                        >
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value={empty}>
                            {branch.id ? 'Same as all branches' : 'No approval needed'}
                          </SelectItem>
                          {approvers.map((option) => (
                            <SelectItem key={option.value} value={option.value}>
                              {option.label} approves
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </TableCell>
                  );
                })}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </SectionCard>
  );
}
