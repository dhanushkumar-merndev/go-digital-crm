'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowLeft,
  Building2,
  CarFront,
  ChevronDown,
  Coins,
  LifeBuoy,
  Pencil,
  UsersRound,
} from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { EChart } from '@/components/charts/e-chart';
import { KpiGrid } from '@/components/shared/kpi-grid';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { ErrorState } from '@/components/shared/page-states';
import { SectionCard } from '@/components/shared/section-card';
import { StatusBadge } from '@/components/shared/status-badge';
import { DealershipDetailSkeleton } from '@/components/skeletons';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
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
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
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
import { Textarea } from '@/components/ui/textarea';
import { toast } from '@/components/ui/toast';
import type { Metric } from '@/lib/domain';
import {
  fetchActivePlans,
  updatePlatformDealership,
  type DealershipRecord,
} from './dealership-api';
import { platformErrorText, ReasonDialog } from './reason-dialog';
import { assignTenantPlan, planAssignErrorMessages } from './subscription-plan-workspace-api';
import {
  fetchPlatformDealershipAdminSummary,
  fetchPlatformDealershipDetail,
  type PlatformDealershipAdminSummary,
} from './dealership-detail-api';
import { TenantStatusDialog, tenantStatusActions } from './dealership-workspace';
import { SeatLimitsCard } from './seat-limits-card';

function dateTime(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? 'Unavailable'
    : new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeStyle: 'short' }).format(date);
}

export function DealershipDetailWorkspace({ organizationId }: { organizationId: string }) {
  const query = useQuery({
    queryKey: ['platform-dealership-detail', organizationId],
    queryFn: ({ signal }) => fetchPlatformDealershipDetail(organizationId, signal),
    staleTime: 60_000,
  });
  const summary = useQuery({
    queryKey: ['platform-dealership-detail', organizationId, 'admin'],
    queryFn: ({ signal }) => fetchPlatformDealershipAdminSummary(organizationId, signal),
  });
  const [statusAction, setStatusAction] =
    useState<Parameters<typeof TenantStatusDialog>[0]['action']>(null);
  const [editOpen, setEditOpen] = useState(false);
  const [planOpen, setPlanOpen] = useState(false);

  if (query.isPending || summary.isPending) return <DealershipDetailSkeleton />;
  if (query.isError || !query.data || summary.isError || !summary.data)
    return (
      <PageShell>
        <ErrorState
          title="Dealership detail is unavailable"
          description="Confirm Super Admin MFA access and that the dealership still exists."
          onRetry={() => {
            void query.refetch();
            void summary.refetch();
          }}
          action={
            <Button asChild size="sm" variant="ghost">
              <Link href="/super-admin/dealerships">Return to dealerships</Link>
            </Button>
          }
        />
      </PageShell>
    );

  const { organization, kpis } = query.data;
  const platform = summary.data;
  const tenantStatus = platform.organization.status as DealershipRecord['status'];
  const allowed = tenantStatusActions(tenantStatus);
  const record = { id: organization.id, name: organization.name };
  const metrics: Metric[] = [
    { label: 'Active branches', value: kpis.branches.toLocaleString('en-IN'), icon: Building2 },
    { label: 'Active users', value: kpis.users.toLocaleString('en-IN'), icon: UsersRound },
    {
      label: 'Leads this week',
      value: kpis.leads_this_week.toLocaleString('en-IN'),
      icon: UsersRound,
    },
    {
      label: 'Bookings this week',
      value: kpis.bookings_this_week.toLocaleString('en-IN'),
      icon: CarFront,
    },
    {
      label: 'Credits',
      value: platform.credit_balance.toLocaleString('en-IN'),
      icon: Coins,
      href: `/super-admin/credits-usage/${organization.id}`,
    },
  ];
  const location = [
    platform.organization.city,
    platform.organization.state,
    platform.organization.country,
  ]
    .filter(Boolean)
    .join(', ');

  return (
    <PageShell>
      <PageHeader
        title={organization.name}
        description={`${organization.legal_name ?? organization.slug} · Created ${dateTime(organization.created_at)}`}
        meta={<StatusBadge value={tenantStatus} />}
        actions={
          <div className="flex flex-wrap gap-2">
            <Button asChild variant="ghost">
              <Link href="/super-admin/dealerships">
                <ArrowLeft className="size-4" /> Dealerships
              </Link>
            </Button>
            <Button variant="outline" onClick={() => setEditOpen(true)}>
              <Pencil className="size-4" />
              Edit details
            </Button>
            {allowed.canRequestSupport ? (
              <Button asChild variant="outline">
                <Link href={`/super-admin/support-sessions?request=${organization.id}`}>
                  <LifeBuoy className="size-4" />
                  Request support
                </Link>
              </Button>
            ) : null}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="outline">
                  Lifecycle
                  <ChevronDown className="size-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-56">
                {tenantStatus === 'UNDER_REVIEW' ? (
                  <DropdownMenuItem asChild>
                    <Link
                      href={`/super-admin/onboarding-reviews?q=${encodeURIComponent(organization.name)}`}
                    >
                      Review onboarding
                    </Link>
                  </DropdownMenuItem>
                ) : null}
                {allowed.canReactivate ? (
                  <DropdownMenuItem onSelect={() => setStatusAction({ record, status: 'ACTIVE' })}>
                    Reactivate
                  </DropdownMenuItem>
                ) : null}
                {allowed.canReopen ? (
                  <DropdownMenuItem
                    onSelect={() => setStatusAction({ record, status: 'CHANGES_REQUIRED' })}
                  >
                    Reopen onboarding
                  </DropdownMenuItem>
                ) : null}
                {allowed.canSuspend ? (
                  <DropdownMenuItem
                    className="text-destructive focus:text-destructive"
                    onSelect={() => setStatusAction({ record, status: 'SUSPENDED' })}
                  >
                    Suspend
                  </DropdownMenuItem>
                ) : null}
                {allowed.canSoftDelete ? (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem asChild className="text-destructive focus:text-destructive">
                      <Link href={`/super-admin/data-retention?request=${organization.id}`}>
                        Soft delete…
                      </Link>
                    </DropdownMenuItem>
                  </>
                ) : null}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        }
      />

      {platform.support ? (
        <Alert>
          <LifeBuoy className="size-4" />
          <AlertTitle>Support session active</AlertTitle>
          <AlertDescription>
            Ends {dateTime(platform.support.expires_at)}.{' '}
            <Link
              className="font-medium underline"
              href={`/super-admin/support-sessions/${platform.support.id}`}
            >
              Open session
            </Link>
          </AlertDescription>
        </Alert>
      ) : null}

      <Card className="shadow-none">
        <CardContent className="grid gap-4 p-5 md:grid-cols-2 xl:grid-cols-4">
          <Detail label="Dealership ID" value={organization.id} monospace />
          <Detail label="GST number" value={organization.gst_number ?? 'Not recorded'} />
          <Detail label="Business Owner" value={organization.owner_name ?? 'Not assigned'} />
          <Detail
            label="Owner contact"
            value={organization.owner_email ?? organization.owner_phone ?? 'Not recorded'}
          />
          <Detail label="Primary email" value={platform.organization.contact_email ?? '—'} />
          <Detail label="Primary phone" value={platform.organization.primary_phone ?? '—'} />
          <Detail label="Location" value={location || '—'} />
          <Detail
            label="OEM / dealer code"
            value={
              [platform.organization.dealer_oem, platform.organization.dealer_code]
                .filter(Boolean)
                .join(' · ') || '—'
            }
          />
          <Detail label="Sales contact" value={platform.organization.sales_contact ?? '—'} />
          <div className="md:col-span-2 min-w-0 xl:col-span-3">
            <Detail label="Notes" value={platform.organization.platform_notes ?? '—'} />
          </div>
        </CardContent>
      </Card>

      <KpiGrid metrics={metrics} />

      <SeatLimitsCard organizationId={organization.id} organizationName={organization.name} />

      <div className="grid gap-5 xl:grid-cols-2">
        <SectionCard
          title="Plan & modules"
          description={platform.plan ? `Plan: ${platform.plan.name}` : 'No plan assigned'}
          actionHref={`/super-admin/modules-entitlements?view=tenants&q=${encodeURIComponent(organization.name)}`}
          actionLabel="Manage entitlements"
        >
          <Button size="sm" variant="outline" className="mb-3" onClick={() => setPlanOpen(true)}>
            {platform.plan ? 'Change plan' : 'Assign plan'}
          </Button>
          {platform.modules.length ? (
            <div className="flex flex-wrap gap-1.5">
              {platform.modules.map((module) => (
                <Badge key={module.module_id} variant={module.enabled ? 'success' : 'outline'}>
                  {module.name}
                  {module.enabled ? '' : ' · off'}
                </Badge>
              ))}
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">No module entitlements yet.</p>
          )}
        </SectionCard>
        <SectionCard
          title="Connected integrations"
          description="Tenant connections by provider. Secrets are never shown."
        >
          {platform.integrations.length ? (
            <div className="grid gap-2 sm:grid-cols-2">
              {platform.integrations.map((item) => (
                <div
                  key={item.provider}
                  className="flex items-center justify-between rounded-md border px-3 py-2 text-sm"
                >
                  <span className="truncate">{item.provider.replaceAll('_', ' ')}</span>
                  <span className="flex items-center gap-1.5">
                    <span className="tabular-nums text-muted-foreground">{item.connections}</span>
                    {item.failing ? (
                      <Badge variant="destructive">{item.failing} failing</Badge>
                    ) : null}
                  </span>
                </div>
              ))}
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">No connections yet.</p>
          )}
        </SectionCard>
      </div>

      <SectionCard
        title="Status history"
        description="Every tenant status change with its reason."
        flush
      >
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>When</TableHead>
              <TableHead>Change</TableHead>
              <TableHead>By</TableHead>
              <TableHead>Reason</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {platform.status_history.map((item) => (
              <TableRow key={item.id}>
                <TableCell className="whitespace-nowrap">{dateTime(item.created_at)}</TableCell>
                <TableCell className="whitespace-nowrap">
                  <span className="inline-flex items-center gap-1.5">
                    {item.from_status ? (
                      <StatusBadge value={item.from_status} />
                    ) : (
                      <span>Created</span>
                    )}
                    <span className="text-muted-foreground">→</span>
                    <StatusBadge value={item.to_status} />
                  </span>
                </TableCell>
                <TableCell>{item.changed_by ?? 'System'}</TableCell>
                <TableCell className="max-w-md truncate text-sm text-muted-foreground">
                  {item.reason ?? '—'}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </SectionCard>

      <div className="grid gap-5 xl:grid-cols-[minmax(0,1.25fr)_minmax(320px,0.75fr)]">
        <Card className="shadow-none">
          <CardHeader>
            <CardTitle className="text-base">Weekly CRM activity</CardTitle>
            <CardDescription>
              Recorded lead and booking activity for the last seven days.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <EChart
              kind="line"
              data={query.data.daily.map((item) => ({
                name: item.name,
                value: item.leads,
                secondary: item.bookings,
              }))}
              className="h-72"
            />
          </CardContent>
        </Card>
        <Card className="shadow-none">
          <CardHeader>
            <CardTitle className="text-base">Lead sources</CardTitle>
            <CardDescription>New CRM leads this week by recorded source.</CardDescription>
          </CardHeader>
          <CardContent>
            <EChart kind="donut" data={query.data.lead_sources} className="h-72" />
          </CardContent>
        </Card>
      </div>

      <div className="grid gap-5 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <Card className="overflow-hidden shadow-none">
          <CardHeader className="border-b">
            <CardTitle className="text-base">Branch summary</CardTitle>
            <CardDescription>Active branches and scope-neutral operational counts.</CardDescription>
          </CardHeader>
          <CardContent className="p-0">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Branch</TableHead>
                  <TableHead>Code</TableHead>
                  <TableHead className="text-right">Users</TableHead>
                  <TableHead className="text-right">Leads · 7 days</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {query.data.branches.map((branch) => (
                  <TableRow key={branch.id}>
                    <TableCell className="font-medium">{branch.name}</TableCell>
                    <TableCell className="font-mono text-xs text-muted-foreground">
                      {branch.code}
                    </TableCell>
                    <TableCell className="text-right">
                      {branch.users.toLocaleString('en-IN')}
                    </TableCell>
                    <TableCell className="text-right">
                      {branch.leads_this_week.toLocaleString('en-IN')}
                    </TableCell>
                  </TableRow>
                ))}
                {!query.data.branches.length ? (
                  <TableRow>
                    <TableCell
                      colSpan={4}
                      className="h-24 text-center text-sm text-muted-foreground"
                    >
                      No active branches are configured.
                    </TableCell>
                  </TableRow>
                ) : null}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
        <Card className="overflow-hidden shadow-none">
          <CardHeader className="border-b">
            <CardTitle className="text-base">Recent activity</CardTitle>
            <CardDescription>
              Sanitized tenant audit events; credentials and payloads remain hidden.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-0 p-0">
            {query.data.recent_activity.map((event) => (
              <div key={event.id} className="border-b px-5 py-3 last:border-b-0">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 break-words">
                    <p className="text-sm font-medium">{event.action}</p>
                    <p className="mt-1 text-xs text-muted-foreground">
                      {event.summary ?? event.resource_type}
                    </p>
                  </div>
                  <span className="shrink-0 text-xs text-muted-foreground">
                    {dateTime(event.created_at)}
                  </span>
                </div>
              </div>
            ))}
            {!query.data.recent_activity.length ? (
              <p className="p-8 text-center text-sm text-muted-foreground">No recent activity.</p>
            ) : null}
          </CardContent>
        </Card>
      </div>
      <TenantStatusDialog
        action={statusAction}
        onOpenChange={(open) => !open && setStatusAction(null)}
      />
      {planOpen ? (
        <AssignPlanDialog
          organizationId={organization.id}
          organizationName={organization.name}
          currentPlanId={platform.plan?.id ?? null}
          onClose={() => setPlanOpen(false)}
        />
      ) : null}
      <EditDealershipDialog
        open={editOpen}
        onOpenChange={setEditOpen}
        organization={{ ...platform.organization, name: organization.name }}
      />
    </PageShell>
  );
}

/** Moves the dealership to a plan; optionally copies the plan's modules over. Audited. */
function AssignPlanDialog({
  organizationId,
  organizationName,
  currentPlanId,
  onClose,
}: {
  organizationId: string;
  organizationName: string;
  currentPlanId: string | null;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const plans = useQuery({
    queryKey: ['platform-active-plans'],
    queryFn: ({ signal }) => fetchActivePlans(signal),
    staleTime: 60_000,
  });
  const [planId, setPlanId] = useState(currentPlanId ?? '');
  const [applyModules, setApplyModules] = useState(true);
  const [error, setError] = useState<string | null>(null);
  return (
    <ReasonDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={currentPlanId ? 'Change plan' : 'Assign plan'}
      description={
        <>
          Sets the plan for <span className="font-medium text-foreground">{organizationName}</span>.
          Limits on the plan apply from now.
        </>
      }
      confirmLabel="Save plan"
      error={error}
      onConfirm={async (reason) => {
        if (!planId) {
          setError('Choose a plan.');
          return;
        }
        try {
          const result = await assignTenantPlan({ organizationId, planId, applyModules, reason });
          toast.add({
            type: 'success',
            title: `Plan set to ${result.plan}`,
            description: applyModules
              ? `${result.modules_changed} module setting(s) changed to match the plan.`
              : 'Module settings were left as they were.',
          });
          await Promise.all([
            queryClient.invalidateQueries({
              queryKey: ['platform-dealership-detail', organizationId],
            }),
            queryClient.invalidateQueries({ queryKey: ['platform-dealerships'] }),
            queryClient.invalidateQueries({ queryKey: ['platform-entitlements'] }),
            queryClient.invalidateQueries({ queryKey: ['platform-subscription-plans'] }),
          ]);
          onClose();
        } catch (failure) {
          setError(platformErrorText(failure, planAssignErrorMessages));
        }
      }}
    >
      <div className="grid gap-1.5">
        <Label>Plan</Label>
        <Select value={planId} onValueChange={setPlanId}>
          <SelectTrigger>
            <SelectValue placeholder={plans.isPending ? 'Loading plans…' : 'Choose a plan'} />
          </SelectTrigger>
          <SelectContent>
            {(plans.data ?? []).map((plan) => (
              <SelectItem key={plan.id} value={plan.id}>
                {plan.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <label className="flex items-start gap-2 text-sm">
        <Checkbox
          checked={applyModules}
          onCheckedChange={(checked) => setApplyModules(checked === true)}
          className="mt-0.5"
        />
        <span>
          Match modules to the plan
          <span className="block text-xs text-muted-foreground">
            Turns on the plan&apos;s modules and turns off the rest. Untick to keep today&apos;s
            module settings.
          </span>
        </span>
      </label>
    </ReasonDialog>
  );
}

function EditDealershipDialog({
  open,
  onOpenChange,
  organization,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  organization: PlatformDealershipAdminSummary['organization'];
}) {
  const queryClient = useQueryClient();
  const initial = {
    name: organization.name,
    contact_email: organization.contact_email ?? '',
    primary_phone: organization.primary_phone ?? '',
    country: organization.country ?? '',
    state: organization.state ?? '',
    city: organization.city ?? '',
    dealer_oem: organization.dealer_oem ?? '',
    dealer_code: organization.dealer_code ?? '',
    sales_contact: organization.sales_contact ?? '',
    notes: organization.platform_notes ?? '',
  };
  const [form, setForm] = useState(initial);
  const mutation = useMutation({
    mutationFn: () => {
      const changed = Object.fromEntries(
        Object.entries(form).filter(
          ([key, value]) => value !== initial[key as keyof typeof initial],
        ),
      );
      return updatePlatformDealership({ organizationId: organization.id, details: changed });
    },
    onSuccess: () => {
      toast.add({ type: 'success', title: 'Dealership details saved' });
      void queryClient.invalidateQueries({
        queryKey: ['platform-dealership-detail', organization.id],
      });
      void queryClient.invalidateQueries({ queryKey: ['platform-dealerships'] });
      onOpenChange(false);
    },
  });
  const fields: Array<[keyof typeof initial, string, string?]> = [
    ['name', 'Dealership name'],
    ['contact_email', 'Primary email', 'email'],
    ['primary_phone', 'Primary phone', 'tel'],
    ['country', 'Country'],
    ['state', 'State'],
    ['city', 'City'],
    ['dealer_oem', 'OEM / brand'],
    ['dealer_code', 'Dealer code'],
    ['sales_contact', 'Sales contact'],
  ];
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (next) setForm(initial);
        onOpenChange(next);
      }}
    >
      <DialogContent size="lg">
        <DialogHeader>
          <DialogTitle>Edit platform details</DialogTitle>
          <DialogDescription>
            Contact and account details Go Digital Marketing keeps for this dealership. Legal
            identity (legal name, GST) comes from the owner&apos;s onboarding submission.
          </DialogDescription>
        </DialogHeader>
        <form
          className="mt-2 grid gap-4 sm:grid-cols-2"
          onSubmit={(event) => {
            event.preventDefault();
            mutation.mutate();
          }}
        >
          {fields.map(([key, label, type]) => (
            <label key={key} className="grid gap-1.5 text-sm font-medium">
              {label}
              <Input
                type={type ?? 'text'}
                value={form[key]}
                required={key === 'name'}
                minLength={key === 'name' ? 2 : undefined}
                maxLength={key === 'contact_email' ? 254 : 160}
                onChange={(event) =>
                  setForm((current) => ({ ...current, [key]: event.target.value }))
                }
              />
            </label>
          ))}
          <label className="grid gap-1.5 text-sm font-medium sm:col-span-2">
            Notes
            <Textarea
              value={form.notes}
              maxLength={1000}
              rows={3}
              onChange={(event) =>
                setForm((current) => ({ ...current, notes: event.target.value }))
              }
            />
          </label>
          {mutation.isError ? (
            <Alert variant="destructive" className="sm:col-span-2">
              <AlertDescription>
                The details were not saved. Check the values and try again.
              </AlertDescription>
            </Alert>
          ) : null}
          <DialogFooter className="sm:col-span-2">
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={mutation.isPending}>
              {mutation.isPending ? 'Saving…' : 'Save details'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function Detail({
  label,
  value,
  monospace = false,
}: {
  label: string;
  value: string;
  monospace?: boolean;
}) {
  return (
    <div className="min-w-0">
      <p className="text-xs font-medium text-muted-foreground">{label}</p>
      <p
        className={
          monospace
            ? 'mt-1 truncate font-mono text-xs text-foreground'
            : 'mt-1 truncate text-sm font-semibold'
        }
      >
        {value}
      </p>
    </div>
  );
}
