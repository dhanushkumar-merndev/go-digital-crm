'use client';

import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { SectionCard } from '@/components/shared/section-card';
import { UnderlineTabs } from '@/components/shared/underline-tabs';
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Blocks, CheckCircle2, Coins, Plus, ShieldCheck } from 'lucide-react';
import { KpiGrid } from '@/components/shared/kpi-grid';
import { SubscriptionPlanSkeleton } from '@/components/skeletons';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { toast } from '@/components/ui/toast';
import type { Metric, PageSpec } from '@/lib/domain';
import { formatCurrency } from '@/lib/format';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import {
  fetchSubscriptionPlanWorkspace,
  planDetailsOf,
  planLimitFields,
  planPriceFields,
  saveSubscriptionPlan,
  supportLevelLabels,
  type PlanDetails,
  type SubscriptionPlan,
  type SubscriptionPlanWorkspace,
} from './subscription-plan-workspace-api';

const number = new Intl.NumberFormat('en-IN');

/** "50 users", "Unlimited" */
function limitText(value: number | null | undefined, unit: string, key?: string) {
  // No monthly Credits means none are added, not that they are free.
  if (key === 'monthly_credit_allowance' && !value) return 'None';
  if (value === null || value === undefined) return 'Unlimited';
  return unit ? `${number.format(value)} ${unit}` : number.format(value);
}

function requestId() {
  return globalThis.crypto.randomUUID();
}

function PlanDialog({
  workspace,
  plan,
  onClose,
}: {
  workspace: SubscriptionPlanWorkspace;
  plan: SubscriptionPlan | null;
  onClose: () => void;
}) {
  const [name, setName] = useState(plan?.name ?? '');
  const [active, setActive] = useState(plan?.active ?? true);
  const [moduleIds, setModuleIds] = useState<string[]>(
    plan?.modules.map((module) => module.id) ?? [],
  );
  const [details, setDetails] = useState<PlanDetails>(
    plan ? planDetailsOf(plan) : { support_level: 'STANDARD' },
  );
  const [prevPlan, setPrevPlan] = useState(plan);
  if (prevPlan !== plan) {
    setPrevPlan(plan);
    setName(plan?.name ?? '');
    setActive(plan?.active ?? true);
    setModuleIds(plan?.modules.map((module) => module.id) ?? []);
    setDetails(plan ? planDetailsOf(plan) : { support_level: 'STANDARD' });
  }
  const queryClient = useQueryClient();
  const mutation = useMutation({
    meta: { toast: false },
    mutationFn: saveSubscriptionPlan,
    onSuccess: async () => {
      toast.add({
        type: 'success',
        title: 'Plan saved',
        description: 'The plan-feature matrix was audited.',
      });
      await queryClient.invalidateQueries({ queryKey: ['platform-subscription-plans'] });
      onClose();
    },
    onError: () =>
      toast.add({
        type: 'error',
        title: 'Plan not saved',
        description: 'Try again. If it keeps failing, sign out and in again.',
      }),
  });
  const toggleModule = (moduleId: string) =>
    setModuleIds((current) =>
      current.includes(moduleId) ? current.filter((id) => id !== moduleId) : [...current, moduleId],
    );

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent size="lg">
        <DialogHeader>
          <DialogTitle>{plan ? 'Edit subscription plan' : 'Create subscription plan'}</DialogTitle>
          <DialogDescription>
            What a dealership on this plan gets: limits, support level and modules. Leave a limit
            empty for unlimited. New limits and monthly Credits apply at once to every dealership on
            the plan; modules change only when you re-apply the plan from the dealership.
          </DialogDescription>
        </DialogHeader>
        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            mutation.mutate({
              planId: plan?.id ?? null,
              name,
              active,
              moduleIds,
              requestId: requestId(),
              details: {
                ...details,
                description: details.description?.trim() || null,
              },
            });
          }}
        >
          <label className="grid gap-1.5 text-sm font-medium">
            Plan name
            <Input
              value={name}
              onChange={(event) => setName(event.target.value)}
              minLength={2}
              maxLength={120}
              required
            />
          </label>
          <label className="grid gap-1.5 text-sm font-medium">
            Description (optional)
            <Textarea
              value={details.description ?? ''}
              onChange={(event) => setDetails({ ...details, description: event.target.value })}
              maxLength={500}
              rows={2}
            />
          </label>
          <div className="grid gap-3 sm:grid-cols-2">
            {planPriceFields.map((field) => (
              <label key={field.key} className="grid gap-1.5 text-sm font-medium">
                {field.label}
                <Input
                  type="number"
                  min={0}
                  step="0.01"
                  placeholder="No price set"
                  value={details[field.key] ?? ''}
                  onChange={(event) =>
                    setDetails({
                      ...details,
                      [field.key]:
                        event.target.value === '' ? null : Math.max(0, Number(event.target.value)),
                    })
                  }
                />
              </label>
            ))}
          </div>
          <div className="grid gap-3 sm:grid-cols-3">
            {planLimitFields.map((field) => (
              <label key={field.key} className="grid gap-1.5 text-sm font-medium">
                {field.label}
                {field.unit ? ` (${field.unit})` : ''}
                <Input
                  type="number"
                  min={0}
                  inputMode="numeric"
                  placeholder={field.key === 'monthly_credit_allowance' ? 'None' : 'Unlimited'}
                  value={details[field.key] ?? ''}
                  onChange={(event) =>
                    setDetails({
                      ...details,
                      [field.key]:
                        event.target.value === '' ? null : Math.max(0, Number(event.target.value)),
                    })
                  }
                />
              </label>
            ))}
            <label className="grid gap-1.5 text-sm font-medium">
              Support level
              <Select
                value={details.support_level ?? 'STANDARD'}
                onValueChange={(value) =>
                  setDetails({ ...details, support_level: value as PlanDetails['support_level'] })
                }
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {Object.entries(supportLevelLabels).map(([value, label]) => (
                    <SelectItem key={value} value={value}>
                      {label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
          </div>
          <div className="flex items-center justify-between rounded-lg border p-3">
            <div>
              <p className="text-sm font-medium">Plan is active</p>
              <p className="text-xs text-muted-foreground">
                Inactive plans are retained and cannot be selected for new configuration.
              </p>
            </div>
            <Button
              type="button"
              variant={active ? 'default' : 'outline'}
              size="sm"
              onClick={() => setActive((value) => !value)}
            >
              {active ? 'Active' : 'Inactive'}
            </Button>
          </div>
          <div>
            <p className="text-sm font-medium">Included modules</p>
            <p className="mt-1 text-xs text-muted-foreground">
              Select only modules available in the platform catalog.
            </p>
            <div className="mt-2 grid gap-2 sm:grid-cols-2">
              {workspace.available_modules.map((module) => {
                const selected = moduleIds.includes(module.id);
                return (
                  <Button
                    key={module.id}
                    type="button"
                    variant={selected ? 'secondary' : 'outline'}
                    disabled={!module.active && !selected}
                    className="h-auto justify-start whitespace-normal p-3 text-left"
                    onClick={() => toggleModule(module.id)}
                  >
                    <span>
                      <span className="block text-sm">{module.name}</span>
                      <span className="block font-mono text-[10px] text-muted-foreground">
                        {module.module_key}
                        {module.active ? '' : ' · disabled catalog module'}
                      </span>
                    </span>
                  </Button>
                );
              })}
            </div>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={mutation.isPending}>
              {mutation.isPending ? 'Saving…' : 'Save plan'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function SubscriptionPlanWorkspace({ spec }: { spec: PageSpec }) {
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState<SubscriptionPlan | null | undefined>(undefined);
  const [statusFilter, setStatusFilter] = useState<'all' | 'active' | 'inactive'>('all');
  const query = useQuery({
    queryKey: ['platform-subscription-plans'],
    queryFn: ({ signal }) => fetchSubscriptionPlanWorkspace(signal),
    staleTime: 60_000,
  });
  const workspace = query.data;
  const toggle = useMutation({
    meta: { toast: false },
    mutationFn: (plan: SubscriptionPlan) =>
      saveSubscriptionPlan({
        planId: plan.id,
        name: plan.name,
        active: !plan.active,
        moduleIds: plan.modules.map((module) => module.id),
        requestId: requestId(),
        details: planDetailsOf(plan),
      }),
    onSuccess: async () => {
      toast.add({
        type: 'success',
        title: 'Plan availability updated',
        description: 'The change was recorded in the platform audit log.',
      });
      await queryClient.invalidateQueries({ queryKey: ['platform-subscription-plans'] });
    },
    onError: () =>
      toast.add({
        type: 'error',
        title: 'Plan update failed',
        description: 'Try again. If it keeps failing, sign out and in again.',
      }),
  });
  if (query.isPending) return <SubscriptionPlanSkeleton />;
  if (query.isError || !workspace)
    return (
      <PageShell>
        <PageHeader spec={{ ...spec, primaryAction: undefined }} />
        <ErrorState
          description="Try again. If it keeps failing, sign out and in again."
          onRetry={() => void query.refetch()}
        />
      </PageShell>
    );
  const metrics: Metric[] = [
    {
      label: 'Total plans',
      value: workspace.kpis.total_plans.toLocaleString('en-IN'),
      icon: Coins,
      tone: 'blue',
    },
    {
      label: 'Active plans',
      value: workspace.kpis.active_plans.toLocaleString('en-IN'),
      icon: CheckCircle2,
      tone: 'emerald',
    },
    {
      label: 'Plan-module assignments',
      value: workspace.kpis.module_assignments.toLocaleString('en-IN'),
      icon: Blocks,
      tone: 'violet',
    },
    {
      label: 'Dealerships without a plan',
      value: workspace.kpis.tenants_without_plan.toLocaleString('en-IN'),
      helper: 'Assign one from the dealership page',
      icon: ShieldCheck,
      tone: workspace.kpis.tenants_without_plan ? 'amber' : 'emerald',
      href: '/super-admin/dealerships',
    },
  ];
  const shownPlans = workspace.plans.filter((plan) =>
    statusFilter === 'active' ? plan.active : statusFilter === 'inactive' ? !plan.active : true,
  );
  const moduleRows = workspace.available_modules.filter((module) =>
    shownPlans.some((plan) => plan.modules.some((candidate) => candidate.id === module.id)),
  );
  return (
    <PageShell>
      <PageHeader
        spec={{ ...spec, primaryAction: undefined }}
        description="Plans, limits, and module availability across dealerships."
        actions={
          <Button onClick={() => setEditing(null)}>
            <Plus className="size-4" /> Create plan
          </Button>
        }
      />
      <KpiGrid metrics={metrics} />
      <UnderlineTabs
        ariaLabel="Filter plans by availability"
        value={statusFilter}
        onValueChange={(value) => setStatusFilter(value as typeof statusFilter)}
        tabs={[
          { value: 'all', label: `All plans (${workspace.plans.length})` },
          {
            value: 'active',
            label: `Active (${workspace.plans.filter((plan) => plan.active).length})`,
          },
          {
            value: 'inactive',
            label: `Inactive (${workspace.plans.filter((plan) => !plan.active).length})`,
          },
        ]}
      />
      {shownPlans.length ? (
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
          {shownPlans.map((plan) => (
            <Card key={plan.id} className="flex h-full flex-col border-slate-200/90 shadow-none">
              <CardHeader className="border-b border-slate-100 pb-3">
                <div className="flex items-center justify-between gap-2">
                  <CardTitle className="text-base">{plan.name}</CardTitle>
                  <Badge variant={plan.active ? 'success' : 'outline'}>
                    {plan.active ? 'Active' : 'Inactive'}
                  </Badge>
                </div>
                <CardDescription className="line-clamp-2">
                  {plan.description ||
                    `${plan.modules.length} modules · ${supportLevelLabels[plan.support_level]}`}
                </CardDescription>
              </CardHeader>
              <CardContent className="flex flex-1 flex-col gap-3 p-4">
                <div>
                  <p className="text-xl font-bold tabular-nums text-heading">
                    {plan.price_monthly_inr === null
                      ? 'No price set'
                      : `${formatCurrency(plan.price_monthly_inr)} / mo`}
                  </p>
                  {plan.price_yearly_inr !== null ? (
                    <p className="text-xs text-muted-foreground">
                      or {formatCurrency(plan.price_yearly_inr)} / year
                    </p>
                  ) : null}
                </div>
                <dl className="divide-y divide-slate-100 border-t border-slate-100 text-xs">
                  {planLimitFields.map((field) => (
                    <div key={field.key} className="flex items-center justify-between py-1.5">
                      <dt className="text-muted-foreground">{field.label}</dt>
                      <dd className="font-medium tabular-nums text-heading">
                        {limitText(plan[field.key], field.unit, field.key)}
                      </dd>
                    </div>
                  ))}
                  <div className="flex items-center justify-between py-1.5">
                    <dt className="text-muted-foreground">Modules</dt>
                    <dd className="font-medium tabular-nums text-heading">{plan.modules.length}</dd>
                  </div>
                  <div className="flex items-center justify-between py-1.5">
                    <dt className="text-muted-foreground">Dealerships</dt>
                    <dd className="font-medium tabular-nums text-heading">
                      {number.format(plan.tenant_count)}
                    </dd>
                  </div>
                </dl>
                <div className="mt-auto flex gap-2 pt-1">
                  <Button
                    variant="outline"
                    size="sm"
                    className="flex-1"
                    onClick={() => setEditing(plan)}
                  >
                    Edit plan
                  </Button>
                  <Button
                    variant={plan.active ? 'outline' : 'default'}
                    size="sm"
                    disabled={toggle.isPending}
                    onClick={() => toggle.mutate(plan)}
                  >
                    {plan.active ? 'Deactivate' : 'Activate'}
                  </Button>
                </div>
              </CardContent>
            </Card>
          ))}
        </div>
      ) : (
        <SectionCard title="Plans">
          <EmptyState
            bare
            title="No plans in this status"
            description="Switch tabs or create a new subscription plan."
          />
        </SectionCard>
      )}
      <SectionCard
        title="Feature comparison"
        description="Limits, support tier, and included modules side by side."
        flush
      >
        <div className="overflow-x-auto">
          <Table className="min-w-[720px]">
            <TableHeader>
              <TableRow>
                <TableHead>Feature</TableHead>
                {shownPlans.map((plan) => (
                  <TableHead key={plan.id} className="text-center">
                    {plan.name}
                  </TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {planLimitFields.map((field) => (
                <TableRow key={field.key} className="bg-slate-50/40">
                  <TableCell className="font-medium">
                    {field.label}
                    {field.unit ? ` (${field.unit})` : ''}
                  </TableCell>
                  {shownPlans.map((plan) => (
                    <TableCell key={plan.id} className="text-center tabular-nums">
                      {limitText(plan[field.key], '', field.key)}
                    </TableCell>
                  ))}
                </TableRow>
              ))}
              <TableRow className="bg-slate-50/40">
                <TableCell className="font-medium">Support</TableCell>
                {shownPlans.map((plan) => (
                  <TableCell key={plan.id} className="text-center">
                    {supportLevelLabels[plan.support_level]}
                  </TableCell>
                ))}
              </TableRow>
              {moduleRows.map((module) => (
                <TableRow key={module.id} className="hover:bg-slate-50/70">
                  <TableCell>
                    <p className="font-medium text-heading">{module.name}</p>
                    <p className="font-mono text-xs text-muted-foreground">{module.module_key}</p>
                  </TableCell>
                  {shownPlans.map((plan) => (
                    <TableCell key={plan.id} className="text-center">
                      {plan.modules.some((candidate) => candidate.id === module.id) ? (
                        <Badge variant="success">Included</Badge>
                      ) : (
                        <span className="text-muted-foreground">—</span>
                      )}
                    </TableCell>
                  ))}
                </TableRow>
              ))}
              {!moduleRows.length ? (
                <TableRow>
                  <TableCell
                    colSpan={Math.max(2, shownPlans.length + 1)}
                    className="p-10 text-center text-sm text-muted-foreground"
                  >
                    No module assignments have been configured for these plans.
                  </TableCell>
                </TableRow>
              ) : null}
            </TableBody>
          </Table>
        </div>
      </SectionCard>
      {editing !== undefined ? (
        <PlanDialog workspace={workspace} plan={editing} onClose={() => setEditing(undefined)} />
      ) : null}
    </PageShell>
  );
}
