'use client';

import { ErrorState } from '@/components/shared/page-states';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Blocks, CheckCircle2, Coins, Plus, ShieldCheck } from 'lucide-react';
import { KpiGrid } from '@/components/shared/kpi-grid';
import { SubscriptionPlanSkeleton } from '@/components/skeletons';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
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
  saveSubscriptionPlan,
  supportLevelLabels,
  type PlanDetails,
  type SubscriptionPlan,
  type SubscriptionPlanWorkspace,
} from './subscription-plan-workspace-api';

const number = new Intl.NumberFormat('en-IN');

/** "50 users", "Unlimited" */
function limitText(value: number | null | undefined, unit: string) {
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
        description: 'Check your Super Admin MFA session and retry.',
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
            empty for unlimited. Changing a plan does not change dealerships already on it until you
            re-apply it from the dealership.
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
          <div className="grid gap-3 sm:grid-cols-3">
            {planLimitFields.map((field) => (
              <label key={field.key} className="grid gap-1.5 text-sm font-medium">
                {field.label}
                {field.unit ? ` (${field.unit})` : ''}
                <Input
                  type="number"
                  min={0}
                  inputMode="numeric"
                  placeholder="Unlimited"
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
        description: 'Please retry after confirming your MFA session.',
      }),
  });
  if (query.isPending) return <SubscriptionPlanSkeleton />;
  if (query.isError || !workspace)
    return (
      <PageShell>
        <PageHeader spec={{ ...spec, primaryAction: undefined }} />
        <ErrorState
          description="Subscription plans are unavailable. Confirm Super Admin MFA access and deploy the plan workspace migration."
          onRetry={() => void query.refetch()}
        />
      </PageShell>
    );
  const metrics: Metric[] = [
    {
      label: 'Total plans',
      value: workspace.kpis.total_plans.toLocaleString('en-IN'),
      icon: Coins,
    },
    {
      label: 'Active plans',
      value: workspace.kpis.active_plans.toLocaleString('en-IN'),
      icon: CheckCircle2,
    },
    {
      label: 'Plan-module assignments',
      value: workspace.kpis.module_assignments.toLocaleString('en-IN'),
      icon: Blocks,
    },
    {
      label: 'Dealerships without a plan',
      value: workspace.kpis.tenants_without_plan.toLocaleString('en-IN'),
      helper: 'Assign one from the dealership page',
      icon: ShieldCheck,
      tone: workspace.kpis.tenants_without_plan ? 'warning' : 'default',
      href: '/super-admin/dealerships',
    },
  ];
  const moduleRows = workspace.available_modules.filter((module) =>
    workspace.plans.some((plan) => plan.modules.some((candidate) => candidate.id === module.id)),
  );
  return (
    <PageShell>
      <PageHeader
        spec={{ ...spec, primaryAction: undefined }}
        description="Plans and the features each one includes."
        actions={
          <>
            <Button onClick={() => setEditing(null)}>
              <Plus className="size-4" /> Create plan
            </Button>
          </>
        }
      />
      <KpiGrid metrics={metrics} />
      <div className="grid gap-4 xl:grid-cols-4">
        {workspace.plans.map((plan) => (
          <Card key={plan.id} className="shadow-none">
            <CardHeader className="pb-3">
              <div className="flex items-center justify-between gap-3">
                <CardTitle className="text-base">{plan.name}</CardTitle>
                <Badge variant={plan.active ? 'success' : 'outline'}>
                  {plan.active ? 'Active' : 'Inactive'}
                </Badge>
              </div>
              <CardDescription>
                {plan.description ||
                  `${plan.modules.length} modules · ${supportLevelLabels[plan.support_level]}`}
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              <dl className="grid grid-cols-2 gap-x-3 gap-y-1 text-xs">
                {planLimitFields.map((field) => (
                  <div key={field.key} className="contents">
                    <dt className="text-muted-foreground">{field.label}</dt>
                    <dd className="text-right font-medium">
                      {limitText(plan[field.key], field.unit)}
                    </dd>
                  </div>
                ))}
                <dt className="text-muted-foreground">Dealerships</dt>
                <dd className="text-right font-medium">{number.format(plan.tenant_count)}</dd>
              </dl>
              <div className="flex flex-wrap gap-1.5">
                {plan.modules.slice(0, 6).map((module) => (
                  <Badge key={module.id} variant="secondary">
                    {module.name}
                  </Badge>
                ))}
                {plan.modules.length > 6 ? (
                  <Badge variant="outline">+{plan.modules.length - 6} more</Badge>
                ) : null}
              </div>
              <div className="flex gap-2">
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
      <Card className="overflow-hidden shadow-none">
        <CardHeader>
          <CardTitle className="text-base">Feature comparison</CardTitle>
          <CardDescription>Limits and modules side by side.</CardDescription>
        </CardHeader>
        <CardContent className="overflow-x-auto p-0">
          <table className="w-full min-w-[720px] text-sm">
            <thead className="border-y bg-muted/30">
              <tr>
                <th className="p-3 text-left font-medium">Feature</th>
                {workspace.plans.map((plan) => (
                  <th key={plan.id} className="p-3 text-center font-medium">
                    {plan.name}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {planLimitFields.map((field) => (
                <tr key={field.key} className="border-b bg-muted/10">
                  <td className="p-3 font-medium">
                    {field.label}
                    {field.unit ? ` (${field.unit})` : ''}
                  </td>
                  {workspace.plans.map((plan) => (
                    <td key={plan.id} className="p-3 text-center">
                      {limitText(plan[field.key], '')}
                    </td>
                  ))}
                </tr>
              ))}
              <tr className="border-b bg-muted/10">
                <td className="p-3 font-medium">Support</td>
                {workspace.plans.map((plan) => (
                  <td key={plan.id} className="p-3 text-center">
                    {supportLevelLabels[plan.support_level]}
                  </td>
                ))}
              </tr>
              {moduleRows.map((module) => (
                <tr key={module.id} className="border-b">
                  <td className="p-3">
                    <p className="font-medium">{module.name}</p>
                    <p className="font-mono text-xs text-muted-foreground">{module.module_key}</p>
                  </td>
                  {workspace.plans.map((plan) => (
                    <td key={plan.id} className="p-3 text-center">
                      {plan.modules.some((candidate) => candidate.id === module.id) ? (
                        <Badge variant="success">Included</Badge>
                      ) : (
                        <span className="text-muted-foreground">—</span>
                      )}
                    </td>
                  ))}
                </tr>
              ))}
              {!moduleRows.length ? (
                <tr>
                  <td
                    colSpan={workspace.plans.length + 1}
                    className="p-10 text-center text-sm text-muted-foreground"
                  >
                    No module assignments have been configured.
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </CardContent>
      </Card>
      {editing !== undefined ? (
        <PlanDialog workspace={workspace} plan={editing} onClose={() => setEditing(undefined)} />
      ) : null}
    </PageShell>
  );
}
