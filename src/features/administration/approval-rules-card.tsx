'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Pencil, Plus } from 'lucide-react';
import { useState } from 'react';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { SectionCard } from '@/components/shared/section-card';
import { StatusBadge } from '@/components/shared/status-badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { toast } from '@/components/ui/toast';
import { formatCurrency, formatDateTime, formatPercent } from '@/lib/format';
import { cn } from '@/lib/utils';
import {
  approvalRuleErrorMessage,
  approvalRulesKey,
  discountRoles,
  fetchApprovalRules,
  saveApprovalRule,
  type ApprovalRule,
  type ApprovalRules,
  type RoleLimits,
} from './approval-rules-api';

const ORGANIZATION_SCOPE = 'organization';

type Editing = { rule: ApprovalRule | null };

/**
 * Quotation discount limits (PRD 54.6 §48-49): one share of the price for
 * everyone, or rupees by role. A quotation whose
 * discount is above the limit for its branch goes to an approver; the branch
 * rule wins over the organization rule, and with neither the CRM keeps its
 * original 10%. Rules are switched off rather than deleted, and every save is
 * audited server-side.
 */
export function ApprovalRulesCard() {
  const session = useWorkspaceSession();
  const queryKey = [...approvalRulesKey, ...workspaceQueryScope(session)];
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) => fetchApprovalRules(signal),
    staleTime: 60_000,
  });
  const [editing, setEditing] = useState<Editing | null>(null);
  const data = query.data;
  const organizationRule = data?.rules.find((rule) => rule.branch_id === null);
  const openBranches =
    data?.branches.filter((branch) => !data.rules.some((rule) => rule.branch_id === branch.id)) ??
    [];
  const canAdd = Boolean(data?.can_manage && (!organizationRule || openBranches.length));

  return (
    <SectionCard
      title="Discounts"
      description="A quotation with a bigger discount needs an approval before it can be sent."
      flush
      contentClassName="overflow-x-auto"
      action={
        canAdd ? (
          <Button size="sm" onClick={() => setEditing({ rule: null })}>
            <Plus className="size-4" /> Add rule
          </Button>
        ) : undefined
      }
    >
      {query.isPending ? (
        <div className="space-y-2 p-4">
          {Array.from({ length: 3 }, (_, index) => (
            <Skeleton key={index} className="h-9 w-full" />
          ))}
        </div>
      ) : query.isError || !data ? (
        <ErrorState
          className="border-0"
          title="Approval rules are unavailable"
          description="They need an organization-wide Client Admin or Business Owner session."
          onRetry={() => void query.refetch()}
          retrying={query.isFetching}
        />
      ) : (
        <div className="overflow-x-auto">
          {data.owner_limits?.discount_over != null || data.owner_limits?.cancel_over != null ? (
            <p className="border-b bg-amber-50 px-4 py-2.5 text-xs text-amber-900">
              The Business Owner approves{' '}
              {[
                data.owner_limits.discount_over != null
                  ? `discounts above ${formatCurrency(data.owner_limits.discount_over)}`
                  : null,
                data.owner_limits.cancel_over != null
                  ? `cancelling a booking worth more than ${formatCurrency(data.owner_limits.cancel_over)}`
                  : null,
              ]
                .filter(Boolean)
                .join(' and ')}
              . Your rules apply below that.
            </p>
          ) : null}
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Applies to</TableHead>
                <TableHead>Allowed without asking someone higher</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Last changed</TableHead>
                <TableHead className="text-right">Action</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {!organizationRule ? (
                <TableRow className="hover:bg-slate-50/80">
                  <TableCell className="font-medium">All branches</TableCell>
                  <TableCell>Up to {formatPercent(data.default_percent)} discount</TableCell>
                  <TableCell>
                    <StatusBadge value="Default" />
                  </TableCell>
                  <TableCell className="text-muted-foreground">CRM default</TableCell>
                  <TableCell className="text-right text-xs text-muted-foreground">
                    Add a rule to change it
                  </TableCell>
                </TableRow>
              ) : null}
              {data.rules.map((rule) => (
                <TableRow key={rule.id} className="hover:bg-slate-50/80">
                  <TableCell className="font-medium">
                    {rule.branch_id ? (rule.branch_name ?? 'Branch') : 'All branches'}
                  </TableCell>
                  <TableCell>
                    {rule.role_limits ? (
                      <ul className="flex flex-wrap gap-x-4 gap-y-1">
                        {discountRoles.map((role) => (
                          <li key={role.key} className="whitespace-nowrap">
                            <span className="text-muted-foreground">{role.label}</span>{' '}
                            {formatCurrency(rule.role_limits![role.key])}
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <>Up to {formatPercent(rule.max_discount_percent)} discount</>
                    )}
                  </TableCell>
                  <TableCell>
                    <StatusBadge value={rule.active ? 'Active' : 'Inactive'} />
                  </TableCell>
                  <TableCell className="text-muted-foreground">
                    {formatDateTime(rule.updated_at)}
                    {rule.updated_by_name ? ` · ${rule.updated_by_name}` : ''}
                  </TableCell>
                  <TableCell className="text-right">
                    {data.can_manage ? (
                      <Button variant="ghost" size="sm" onClick={() => setEditing({ rule })}>
                        <Pencil className="size-3.5" /> Edit
                      </Button>
                    ) : null}
                  </TableCell>
                </TableRow>
              ))}
              {!data.rules.length && !data.can_manage ? (
                <TableRow>
                  <TableCell colSpan={5} className="p-0">
                    <EmptyState bare title="No custom approval rules yet" />
                  </TableCell>
                </TableRow>
              ) : null}
            </TableBody>
          </Table>
        </div>
      )}
      {editing && data ? (
        <ApprovalRuleDialog
          key={editing.rule?.id ?? 'new'}
          rule={editing.rule}
          data={data}
          organizationRuleExists={Boolean(organizationRule)}
          openBranches={openBranches}
          onClose={() => setEditing(null)}
          queryKey={queryKey}
        />
      ) : null}
    </SectionCard>
  );
}

function ApprovalRuleDialog({
  rule,
  data,
  organizationRuleExists,
  openBranches,
  onClose,
  queryKey,
}: {
  rule: ApprovalRule | null;
  data: ApprovalRules;
  organizationRuleExists: boolean;
  openBranches: ApprovalRules['branches'];
  onClose: () => void;
  queryKey: readonly unknown[];
}) {
  const queryClient = useQueryClient();
  const [scope, setScope] = useState<string>(
    rule
      ? (rule.branch_id ?? ORGANIZATION_SCOPE)
      : organizationRuleExists
        ? (openBranches[0]?.id ?? ORGANIZATION_SCOPE)
        : ORGANIZATION_SCOPE,
  );
  const [percent, setPercent] = useState(
    String(rule?.max_discount_percent ?? data.default_percent),
  );
  const [byRole, setByRole] = useState(Boolean(rule?.role_limits));
  const [limits, setLimits] = useState<Record<string, string>>(() =>
    Object.fromEntries(
      discountRoles.map(({ key }) => [key, rule?.role_limits ? String(rule.role_limits[key]) : '']),
    ),
  );
  const [active, setActive] = useState(rule?.active ?? true);
  const [requestId] = useState(() => crypto.randomUUID());
  const value = Number(percent);
  const amounts = discountRoles.map(({ key }) => Number(limits[key]));
  const limitsFilled = discountRoles.every(({ key }) => /^\d{1,8}$/.test(limits[key]!.trim()));
  const limitsRise = amounts.every((amount, index) => !index || amount >= amounts[index - 1]!);
  const percentValid =
    percent.trim() !== '' && Number.isFinite(value) && value >= 0 && value <= 100;
  const valid = byRole ? limitsFilled && limitsRise : percentValid;
  const save = useMutation({
    meta: { toast: false },
    mutationFn: () =>
      saveApprovalRule({
        ruleId: rule?.id ?? null,
        expectedVersion: rule?.version ?? null,
        branchId: scope === ORGANIZATION_SCOPE ? null : scope,
        maxDiscountPercent: percentValid ? value : data.default_percent,
        roleLimits: byRole
          ? (Object.fromEntries(
              discountRoles.map(({ key }, index) => [key, amounts[index]!]),
            ) as RoleLimits)
          : null,
        active,
        requestId,
      }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey });
      toast.add({
        type: 'success',
        title: 'Approval rule saved',
        description: 'New quotations use this limit from now on.',
      });
      onClose();
    },
  });

  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent size="sm">
        <DialogHeader>
          <DialogTitle>{rule ? 'Edit approval rule' : 'Add approval rule'}</DialogTitle>
          <DialogDescription>
            Choose one limit for everyone, or a limit in rupees for each role.
          </DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (valid) save.mutate();
          }}
        >
          <div className="grid gap-1.5">
            <Label htmlFor="approval-rule-scope">Applies to</Label>
            <Select value={scope} onValueChange={setScope} disabled={Boolean(rule)}>
              <SelectTrigger id="approval-rule-scope" className="[&>span]:truncate">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {!organizationRuleExists || rule?.branch_id === null ? (
                  <SelectItem value={ORGANIZATION_SCOPE}>All branches</SelectItem>
                ) : null}
                {(rule?.branch_id
                  ? data.branches.filter((branch) => branch.id === rule.branch_id)
                  : openBranches
                ).map((branch) => (
                  <SelectItem key={branch.id} value={branch.id}>
                    {branch.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p className="text-xs text-muted-foreground">
              A branch rule overrides the all-branches rule for that branch.
            </p>
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="approval-rule-kind">Kind of limit</Label>
            <Select
              value={byRole ? 'role' : 'percent'}
              onValueChange={(next) => setByRole(next === 'role')}
            >
              <SelectTrigger id="approval-rule-kind">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="percent">One share of the price for everyone</SelectItem>
                <SelectItem value="role">An amount in rupees for each role</SelectItem>
              </SelectContent>
            </Select>
          </div>
          {byRole ? (
            <div className="grid gap-3">
              {discountRoles.map((role) => (
                <div key={role.key} className="grid grid-cols-[1fr_9rem] items-center gap-3">
                  <Label htmlFor={`limit-${role.key}`}>{role.label} up to (₹)</Label>
                  <Input
                    id={`limit-${role.key}`}
                    inputMode="numeric"
                    className="text-right"
                    placeholder="0"
                    value={limits[role.key]}
                    onChange={(event) => setLimits({ ...limits, [role.key]: event.target.value })}
                  />
                </div>
              ))}
              <p
                className={cn(
                  'text-xs',
                  limitsFilled && !limitsRise ? 'text-destructive' : 'text-muted-foreground',
                )}
              >
                {limitsFilled && !limitsRise
                  ? 'Each role needs the same limit as the role above it in this list, or a higher one.'
                  : 'Above the GM limit, a Client Admin approves. The request goes to the first role whose limit covers the discount.'}
              </p>
            </div>
          ) : (
            <div className="grid gap-1.5">
              <Label htmlFor="approval-rule-percent">Approval needed above (% discount)</Label>
              <Input
                id="approval-rule-percent"
                inputMode="decimal"
                value={percent}
                onChange={(event) => setPercent(event.target.value)}
                aria-invalid={!valid}
              />
              {!valid ? (
                <p className="text-xs text-destructive">Enter a percentage from 0 to 100.</p>
              ) : null}
            </div>
          )}
          <div className="flex items-center justify-between rounded-lg border p-3">
            <div>
              <p className="text-sm font-medium">Rule is on</p>
              <p className="text-xs text-muted-foreground">
                Switched off, the branch falls back to the all-branches limit.
              </p>
            </div>
            <Switch checked={active} onCheckedChange={setActive} aria-label="Rule is on" />
          </div>
          {save.isError ? (
            <p className="text-sm text-destructive">{approvalRuleErrorMessage(save.error)}</p>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose} disabled={save.isPending}>
              Cancel
            </Button>
            <Button type="submit" disabled={!valid || save.isPending}>
              {save.isPending ? 'Saving…' : 'Save rule'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
