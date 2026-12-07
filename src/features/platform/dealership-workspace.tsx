'use client';

import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { flexRender, getCoreRowModel, useReactTable, type ColumnDef } from '@tanstack/react-table';
import {
  Building2,
  LifeBuoy,
  MoreHorizontal,
  PauseCircle,
  PlayCircle,
  Plus,
  RotateCcw,
  Search,
  ShieldAlert,
  Trash2,
} from 'lucide-react';
import Link from 'next/link';
import { usePathname, useSearchParams } from 'next/navigation';
import { useCallback, useMemo, useState } from 'react';
import { ErrorState } from '@/components/shared/page-states';
import { SegmentBar, type Segment } from '@/components/shared/meter';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { StatusBadge } from '@/components/shared/status-badge';
import { TablePagination } from '@/components/shared/table-pagination';
import { DealershipWorkspaceSkeleton } from '@/components/skeletons';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader } from '@/components/ui/card';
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
import { Input } from '@/components/ui/input';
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
import {
  CallingPriceFields,
  callingPriceIsSet,
  callingPriceValid,
  emptyCallingPrice,
  saveCallingPrice,
} from '@/features/calling/calling-price';
import { voiceCallingEnabled } from '@/features/calling/voice-flag';
import { useDebouncedValue } from '@/hooks/use-debounced-value';
import type { PageSpec } from '@/lib/domain';
import { cn } from '@/lib/utils';
import { replaceQueryString } from '@/lib/navigation/replace-query-string';
import { usePlatformRealtimeInvalidation } from '@/lib/realtime/use-realtime-invalidation';
import {
  fetchActivePlans,
  fetchDealerships,
  provisionDealership,
  provisionErrorMessages,
  setTenantStatus,
  tenantStatusErrorMessages,
  type DealershipKpis,
  type DealershipRecord,
  type ProvisionInput,
} from './dealership-api';
import {
  dealershipStatuses,
  parseDealershipQuery,
  toDealershipQueryString,
  toOrganizationSlug,
  type DealershipQuery,
  type DealershipStatus,
} from './dealership-query';
import { platformErrorText, ReasonDialog } from './reason-dialog';

const dateFormat = new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium' });
const dateTimeFormat = new Intl.DateTimeFormat('en-IN', {
  dateStyle: 'medium',
  timeStyle: 'short',
});

function statusLabel(status: string) {
  return status === 'all'
    ? 'All statuses'
    : status.replaceAll('-', ' ').replace(/^./, (letter) => letter.toUpperCase());
}

/**
 * Every dealership in one bar, coloured by status (AGENTS.md §54.10 §10). A chip filters the
 * table; the same chip again clears it.
 */
function DealershipStatusSummary({
  kpis,
  status,
  onStatus,
}: {
  kpis: DealershipKpis;
  status: DealershipStatus;
  onStatus: (status: DealershipStatus) => void;
}) {
  const other = Math.max(
    0,
    kpis.total -
      kpis.active -
      kpis.under_review -
      kpis.suspended -
      kpis.rejected -
      kpis.soft_deleted,
  );
  const pick = (next: DealershipStatus) => onStatus(status === next ? 'all' : next);
  const segments: Segment[] = [
    {
      label: 'Active',
      value: kpis.active,
      tone: 'good',
      active: status === 'active',
      onSelect: () => pick('active'),
    },
    {
      label: 'Onboarding',
      value: other,
      tone: 'info',
      active: status === 'onboarding',
      onSelect: () => pick('onboarding'),
    },
    {
      label: 'Under review',
      value: kpis.under_review,
      tone: 'warn',
      active: status === 'under-review',
      onSelect: () => pick('under-review'),
    },
    {
      label: 'Suspended',
      value: kpis.suspended,
      tone: 'bad',
      active: status === 'suspended',
      onSelect: () => pick('suspended'),
    },
    {
      label: 'Rejected',
      value: kpis.rejected,
      tone: 'muted',
      active: status === 'rejected',
      onSelect: () => pick('rejected'),
    },
    {
      label: 'Soft deleted',
      value: kpis.soft_deleted,
      tone: 'muted',
      active: status === 'soft-deleted',
      onSelect: () => pick('soft-deleted'),
    },
  ];
  const liveShare = kpis.total ? Math.round((kpis.active / kpis.total) * 100) : 0;
  return (
    <Card className="shadow-none">
      <CardContent className="grid gap-5 p-5 lg:grid-cols-[minmax(0,1fr)_auto] lg:items-center">
        <div className="min-w-0">
          <p className="text-sm text-muted-foreground">
            <span className="text-2xl font-semibold text-foreground tabular-nums">
              {kpis.total.toLocaleString('en-IN')}
            </span>{' '}
            dealerships · click a colour to list them
          </p>
          <SegmentBar segments={segments} className="mt-3" />
        </div>
        <div className="flex gap-2">
          <Link
            href="/super-admin/onboarding-reviews"
            className="rounded-lg border px-4 py-3 transition-colors hover:bg-muted/50"
          >
            <p className="text-xs text-muted-foreground">Waiting for your review</p>
            <p
              className={cn(
                'text-xl font-semibold tabular-nums',
                kpis.under_review && 'text-amber-700',
              )}
            >
              {kpis.under_review.toLocaleString('en-IN')}
            </p>
          </Link>
          <div className="rounded-lg border px-4 py-3">
            <p className="text-xs text-muted-foreground">Live on the CRM</p>
            <p className="text-xl font-semibold tabular-nums text-emerald-700">{liveShare}%</p>
          </div>
        </div>
      </CardContent>
    </Card>
  );
}

// ---------------------------------------------------------------- create dialog

const emptyProvision: ProvisionInput = {
  organizationName: '',
  organizationSlug: '',
  legalName: '',
  gstNumber: '',
  ownerName: '',
  ownerEmail: '',
  ownerPhone: '',
  planId: '',
  primaryPhone: '',
  contactEmail: '',
  country: 'India',
  state: '',
  city: '',
  dealerOem: '',
  dealerCode: '',
  salesContact: '',
  notes: '',
};

function Field({
  label,
  optional,
  hint,
  children,
}: {
  label: string;
  optional?: boolean;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <label className="grid gap-1.5 text-sm font-medium">
      <span>
        {label}
        {optional ? <span className="font-normal text-muted-foreground"> (optional)</span> : null}
      </span>
      {children}
      {hint ? <span className="text-xs font-normal text-muted-foreground">{hint}</span> : null}
    </label>
  );
}

function FormSection({ title, description }: { title: string; description?: string }) {
  return (
    <div className="border-t pt-4 first:border-t-0 first:pt-0 sm:col-span-2">
      <p className="text-sm font-semibold">{title}</p>
      {description ? <p className="mt-1 text-xs text-muted-foreground">{description}</p> : null}
    </div>
  );
}

function ProvisionDealershipDialog({
  open,
  onOpenChange,
  onProvisioned,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onProvisioned: (inviteStatus: 'SENT' | 'FAILED', organizationId: string) => void;
}) {
  const [form, setForm] = useState<ProvisionInput>(emptyProvision);
  const [slugEdited, setSlugEdited] = useState(false);
  const [price, setPrice] = useState(emptyCallingPrice);
  const plans = useQuery({
    queryKey: ['platform-active-plans'],
    queryFn: ({ signal }) => fetchActivePlans(signal),
    enabled: open,
  });
  const set = (key: keyof ProvisionInput) => (value: string) =>
    setForm((current) => ({ ...current, [key]: value }));
  const mutation = useMutation({
    mutationFn: provisionDealership,
    onSuccess: async (tenant) => {
      // The tenant exists now; a price that fails to save must not look like a failed tenant.
      if (voiceCallingEnabled && callingPriceIsSet(price) && tenant.organization_id) {
        try {
          await saveCallingPrice(tenant.organization_id, price);
        } catch {
          toast.add({
            type: 'error',
            title: 'Dealership created, calling price not saved',
            description: 'Set it from Calling → Dealerships once the dealership is active.',
          });
        }
      }
      setForm(emptyProvision);
      setSlugEdited(false);
      setPrice(emptyCallingPrice);
      onProvisioned(tenant.invite_status, tenant.organization_id);
      onOpenChange(false);
    },
  });

  return (
    <Dialog open={open} onOpenChange={(next) => !mutation.isPending && onOpenChange(next)}>
      <DialogContent size="xl">
        <DialogHeader>
          <DialogTitle>Create dealership</DialogTitle>
          <DialogDescription>
            Creates an isolated tenant in Onboarding and emails its first Business Owner a one-time
            setup link. You never see or set their password; they choose it, enrol TOTP MFA and
            submit company details for your review.
          </DialogDescription>
        </DialogHeader>
        <form
          className="mt-2 grid max-h-[65vh] gap-4 overflow-y-auto pr-1 sm:grid-cols-2"
          onSubmit={(event) => {
            event.preventDefault();
            mutation.mutate(form);
          }}
        >
          <FormSection title="Organization" />
          <Field label="Dealership name">
            <Input
              value={form.organizationName}
              onChange={(event) => {
                const value = event.target.value;
                setForm((current) => ({
                  ...current,
                  organizationName: value,
                  organizationSlug: slugEdited
                    ? current.organizationSlug
                    : toOrganizationSlug(value),
                }));
              }}
              required
              minLength={2}
              maxLength={160}
            />
          </Field>
          <Field
            label="Tenant slug"
            hint="Permanent lowercase identifier. Check it before creating."
          >
            <Input
              value={form.organizationSlug}
              onChange={(event) => {
                setSlugEdited(true);
                set('organizationSlug')(toOrganizationSlug(event.target.value));
              }}
              required
              minLength={3}
              maxLength={63}
              pattern="[a-z0-9]+(?:-[a-z0-9]+)*"
              autoCapitalize="none"
            />
          </Field>
          <Field label="Legal name" optional>
            <Input
              value={form.legalName}
              onChange={(event) => set('legalName')(event.target.value)}
              maxLength={200}
            />
          </Field>
          <Field label="GST number" optional>
            <Input
              value={form.gstNumber}
              onChange={(event) => set('gstNumber')(event.target.value.toUpperCase())}
              maxLength={15}
              pattern="[0-9]{2}[A-Za-z]{5}[0-9]{4}[A-Za-z][1-9A-Za-z]Z[0-9A-Za-z]"
              className="uppercase"
            />
          </Field>
          <Field label="Primary email" optional>
            <Input
              type="email"
              value={form.contactEmail}
              onChange={(event) => set('contactEmail')(event.target.value)}
              maxLength={254}
            />
          </Field>
          <Field label="Primary phone" optional>
            <Input
              type="tel"
              value={form.primaryPhone}
              onChange={(event) => set('primaryPhone')(event.target.value)}
              maxLength={20}
            />
          </Field>
          <Field label="Country" optional>
            <Input
              value={form.country}
              onChange={(event) => set('country')(event.target.value)}
              maxLength={80}
            />
          </Field>
          <Field label="State" optional>
            <Input
              value={form.state}
              onChange={(event) => set('state')(event.target.value)}
              maxLength={80}
            />
          </Field>
          <Field label="City" optional>
            <Input
              value={form.city}
              onChange={(event) => set('city')(event.target.value)}
              maxLength={80}
            />
          </Field>

          <FormSection
            title="Plan & modules"
            description="The plan's modules become this dealership's starting entitlements. You can override single modules later."
          />
          <Field label="Initial plan" optional>
            <Select
              value={form.planId || 'none'}
              onValueChange={(value) => set('planId')(value === 'none' ? '' : value)}
            >
              <SelectTrigger>
                <SelectValue placeholder="No plan" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="none">No plan yet</SelectItem>
                {(plans.data ?? []).map((plan) => (
                  <SelectItem key={plan.id} value={plan.id}>
                    {plan.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>

          <FormSection
            title="Initial Business Owner"
            description="Must set a password and complete TOTP MFA before onboarding opens."
          />
          <Field label="Owner name">
            <Input
              value={form.ownerName}
              onChange={(event) => set('ownerName')(event.target.value)}
              required
              minLength={2}
              maxLength={160}
              autoComplete="off"
            />
          </Field>
          <Field label="Owner email">
            <Input
              type="email"
              value={form.ownerEmail}
              onChange={(event) => set('ownerEmail')(event.target.value)}
              required
              maxLength={254}
              autoComplete="off"
            />
          </Field>
          <Field label="Owner phone" optional>
            <Input
              type="tel"
              value={form.ownerPhone}
              onChange={(event) => set('ownerPhone')(event.target.value)}
              maxLength={20}
            />
          </Field>

          <FormSection
            title="Dealer details"
            description="Optional; the owner confirms these during onboarding."
          />
          <Field label="OEM / brand" optional>
            <Input
              value={form.dealerOem}
              onChange={(event) => set('dealerOem')(event.target.value)}
              maxLength={120}
            />
          </Field>
          <Field label="Dealer code" optional>
            <Input
              value={form.dealerCode}
              onChange={(event) => set('dealerCode')(event.target.value)}
              maxLength={60}
            />
          </Field>
          <Field
            label="Sales contact"
            optional
            hint="Who at Go Digital Marketing owns this account."
          >
            <Input
              value={form.salesContact}
              onChange={(event) => set('salesContact')(event.target.value)}
              maxLength={160}
            />
          </Field>
          <div className="sm:col-span-2">
            <Field label="Notes" optional>
              <Textarea
                value={form.notes}
                onChange={(event) => set('notes')(event.target.value)}
                maxLength={1000}
                rows={2}
              />
            </Field>
          </div>

          {voiceCallingEnabled ? (
            <>
              <FormSection title="Calling price" />
              <div className="sm:col-span-2">
                <CallingPriceFields value={price} onChange={setPrice} idPrefix="new-tenant-price" />
              </div>
            </>
          ) : null}

          {mutation.isError ? (
            <Alert variant="destructive" className="sm:col-span-2">
              <AlertTitle>Dealership was not created</AlertTitle>
              <AlertDescription>
                {platformErrorText(
                  mutation.error,
                  provisionErrorMessages,
                  'Nothing was created. Check the fields and try again.',
                )}
              </AlertDescription>
            </Alert>
          ) : null}
          <DialogFooter className="sm:col-span-2">
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button
              type="submit"
              disabled={
                form.organizationSlug.length < 3 || mutation.isPending || !callingPriceValid(price)
              }
            >
              {mutation.isPending ? 'Creating and inviting…' : 'Create dealership & invite owner'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------- lifecycle action

type StatusAction = {
  record: Pick<DealershipRecord, 'id' | 'name'>;
  status: 'SUSPENDED' | 'ACTIVE' | 'CHANGES_REQUIRED';
};

const statusActionCopy = {
  SUSPENDED: {
    title: 'Suspend dealership',
    confirm: 'Suspend',
    body: 'Every user of this dealership is signed out and blocked until you reactivate it. Data, integrations and history are kept.',
  },
  ACTIVE: {
    title: 'Reactivate dealership',
    confirm: 'Reactivate',
    body: 'The dealership returns to the status it had before the suspension (Active, or its onboarding step).',
  },
  CHANGES_REQUIRED: {
    title: 'Reopen onboarding',
    confirm: 'Reopen',
    body: 'The rejected onboarding moves to Changes required so the Business Owner can correct it and resubmit.',
  },
} as const;

/** Suspend / reactivate / reopen, shared by the list and the detail page. */
export function TenantStatusDialog({
  action,
  onOpenChange,
  onDone,
}: {
  action: StatusAction | null;
  onOpenChange: (open: boolean) => void;
  onDone?: () => void;
}) {
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const copy = action ? statusActionCopy[action.status] : statusActionCopy.SUSPENDED;
  return (
    <ReasonDialog
      open={Boolean(action)}
      onOpenChange={(open) => {
        if (!open) setError(null);
        onOpenChange(open);
      }}
      title={copy.title}
      description={
        <>
          <span className="font-medium text-foreground">{action?.record.name}</span>. {copy.body}
        </>
      }
      confirmLabel={copy.confirm}
      destructive={action?.status === 'SUSPENDED'}
      error={error}
      onConfirm={async (reason) => {
        if (!action) return;
        try {
          const result = await setTenantStatus({
            organizationId: action.record.id,
            status: action.status,
            reason,
          });
          toast.add({
            type: 'success',
            title: `${action.record.name}: ${result.status.replaceAll('_', ' ').toLowerCase()}`,
            description:
              result.revoked_sessions > 0
                ? `${result.revoked_sessions} signed-in session(s) were ended.`
                : undefined,
          });
          setError(null);
          onOpenChange(false);
          void queryClient.invalidateQueries({ queryKey: ['platform-dealerships'] });
          void queryClient.invalidateQueries({ queryKey: ['platform-dealership-detail'] });
          void queryClient.invalidateQueries({ queryKey: ['platform-business-owners'] });
          onDone?.();
        } catch (failure) {
          setError(platformErrorText(failure, tenantStatusErrorMessages));
        }
      }}
    />
  );
}

/** The lifecycle moves allowed from a status (the server enforces the same). */
export function tenantStatusActions(status: DealershipRecord['status']) {
  return {
    canSuspend: !['SUSPENDED', 'SOFT_DELETED', 'SUPPORT_MAINTENANCE'].includes(status),
    canReactivate: status === 'SUSPENDED',
    canReopen: status === 'REJECTED',
    canSoftDelete: !['SOFT_DELETED', 'SUPPORT_MAINTENANCE'].includes(status),
    canRequestSupport: status === 'ACTIVE',
  };
}

function RowActions({
  record,
  onStatusAction,
}: {
  record: DealershipRecord;
  onStatusAction: (action: StatusAction) => void;
}) {
  const allowed = tenantStatusActions(record.status);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button size="icon" variant="ghost" aria-label={`Actions for ${record.name}`}>
          <MoreHorizontal className="size-4" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-56">
        <DropdownMenuItem asChild>
          <Link href={`/super-admin/dealerships/${record.id}`}>
            <Building2 className="size-4" />
            Open dealership
          </Link>
        </DropdownMenuItem>
        {record.status === 'UNDER_REVIEW' ? (
          <DropdownMenuItem asChild>
            <Link href={`/super-admin/onboarding-reviews?q=${encodeURIComponent(record.name)}`}>
              <ShieldAlert className="size-4" />
              Review onboarding
            </Link>
          </DropdownMenuItem>
        ) : null}
        {allowed.canRequestSupport ? (
          <DropdownMenuItem asChild>
            <Link href={`/super-admin/support-sessions?request=${record.id}`}>
              <LifeBuoy className="size-4" />
              Request support access
            </Link>
          </DropdownMenuItem>
        ) : null}
        <DropdownMenuSeparator />
        {allowed.canReactivate ? (
          <DropdownMenuItem onSelect={() => onStatusAction({ record, status: 'ACTIVE' })}>
            <PlayCircle className="size-4" />
            Reactivate
          </DropdownMenuItem>
        ) : null}
        {allowed.canReopen ? (
          <DropdownMenuItem onSelect={() => onStatusAction({ record, status: 'CHANGES_REQUIRED' })}>
            <RotateCcw className="size-4" />
            Reopen onboarding
          </DropdownMenuItem>
        ) : null}
        {allowed.canSuspend ? (
          <DropdownMenuItem
            className="text-destructive focus:text-destructive"
            onSelect={() => onStatusAction({ record, status: 'SUSPENDED' })}
          >
            <PauseCircle className="size-4" />
            Suspend
          </DropdownMenuItem>
        ) : null}
        {allowed.canSoftDelete ? (
          <DropdownMenuItem asChild className="text-destructive focus:text-destructive">
            <Link href={`/super-admin/data-retention?request=${record.id}`}>
              <Trash2 className="size-4" />
              Soft delete…
            </Link>
          </DropdownMenuItem>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

// ---------------------------------------------------------------- table

function DealershipTable({
  data,
  query,
  onQueryChange,
  isFetching,
  onStatusAction,
}: {
  data: Awaited<ReturnType<typeof fetchDealerships>>;
  query: DealershipQuery;
  onQueryChange: (next: Partial<DealershipQuery>) => void;
  isFetching: boolean;
  onStatusAction: (action: StatusAction) => void;
}) {
  const plans = useQuery({
    queryKey: ['platform-active-plans'],
    queryFn: ({ signal }) => fetchActivePlans(signal),
  });
  const columns = useMemo<ColumnDef<DealershipRecord>[]>(
    () => [
      {
        id: 'name',
        header: 'Dealership',
        cell: ({ row }) => (
          <div className="min-w-44">
            <Link
              className="font-medium text-blue-700 hover:underline"
              href={`/super-admin/dealerships/${row.original.id}`}
            >
              {row.original.name}
            </Link>
            <p className="font-mono text-[11px] text-muted-foreground">{row.original.slug}</p>
          </div>
        ),
      },
      {
        id: 'owner',
        header: 'Business Owner',
        cell: ({ row }) =>
          row.original.owner ? (
            <div>
              <p>{row.original.owner.full_name}</p>
              <p className="text-xs text-muted-foreground">{row.original.owner.email}</p>
            </div>
          ) : (
            <span className="text-muted-foreground">Not assigned</span>
          ),
      },
      {
        id: 'location',
        header: 'Location',
        cell: ({ row }) =>
          [row.original.city, row.original.state].filter(Boolean).join(', ') || '—',
      },
      {
        id: 'size',
        header: 'Branches / users',
        cell: ({ row }) => (
          <span className="tabular-nums">
            {row.original.branch_count} / {row.original.user_count}
          </span>
        ),
      },
      {
        id: 'plan',
        header: 'Plan',
        cell: ({ row }) => (
          <div>
            <p>{row.original.plan?.name ?? 'No plan'}</p>
            <p className="text-xs text-muted-foreground">{row.original.module_count} modules</p>
          </div>
        ),
      },
      {
        id: 'credits',
        header: 'Credits',
        cell: ({ row }) => (
          <Link
            className="tabular-nums hover:underline"
            href={`/super-admin/credits-usage/${row.original.id}`}
          >
            {row.original.credit_balance.toLocaleString('en-IN')}
          </Link>
        ),
      },
      {
        id: 'status',
        header: 'Status',
        cell: ({ row }) => <StatusBadge value={row.original.status} />,
      },
      {
        id: 'created',
        header: 'Created',
        cell: ({ row }) => (
          <span className="text-xs text-muted-foreground">
            {dateFormat.format(new Date(row.original.created_at))}
          </span>
        ),
      },
      {
        id: 'activity',
        header: 'Last activity',
        cell: ({ row }) => (
          <span className="text-xs text-muted-foreground">
            {row.original.last_activity_at
              ? dateTimeFormat.format(new Date(row.original.last_activity_at))
              : 'None yet'}
          </span>
        ),
      },
      {
        id: 'action',
        header: () => <span className="sr-only">Actions</span>,
        cell: ({ row }) => <RowActions record={row.original} onStatusAction={onStatusAction} />,
      },
    ],
    [onStatusAction],
  );
  // TanStack Table returns an imperative model; React Compiler intentionally skips this hook.
  // eslint-disable-next-line react-hooks/incompatible-library
  const table = useReactTable({
    data: data.records,
    columns,
    getRowId: (row) => row.id,
    getCoreRowModel: getCoreRowModel(),
    manualPagination: true,
    manualSorting: true,
    rowCount: data.total,
  });
  return (
    <Card className="overflow-hidden shadow-none">
      <CardHeader className="border-b p-4">
        <div className="flex flex-col gap-3 xl:flex-row xl:items-center">
          <div className="relative min-w-0 flex-1 xl:max-w-sm">
            <Search className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={query.search}
              onChange={(event) => onQueryChange({ search: event.target.value, page: 1 })}
              className="pl-9"
              placeholder="Search name, slug, tenant ID, owner email or phone…"
              aria-label="Search dealerships"
            />
          </div>
          <div className="flex flex-wrap gap-2">
            <Select
              value={query.status}
              onValueChange={(status) =>
                onQueryChange({ status: status as DealershipStatus, page: 1 })
              }
            >
              <SelectTrigger className="w-[185px]" aria-label="Status">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {dealershipStatuses.map((status) => (
                  <SelectItem key={status} value={status}>
                    {statusLabel(status)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select
              value={query.plan || 'all'}
              onValueChange={(plan) => onQueryChange({ plan: plan === 'all' ? '' : plan, page: 1 })}
            >
              <SelectTrigger className="w-[150px]" aria-label="Plan">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All plans</SelectItem>
                {(plans.data ?? []).map((plan) => (
                  <SelectItem key={plan.id} value={plan.id}>
                    {plan.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Input
              value={query.state}
              onChange={(event) => onQueryChange({ state: event.target.value, page: 1 })}
              className="w-[140px]"
              placeholder="State"
              aria-label="State or region"
            />
            <Select
              value={query.sort}
              onValueChange={(sort) =>
                onQueryChange({ sort: sort as DealershipQuery['sort'], page: 1 })
              }
            >
              <SelectTrigger className="w-[170px]" aria-label="Sort">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="created:desc">Created: newest</SelectItem>
                <SelectItem value="created:asc">Created: oldest</SelectItem>
                <SelectItem value="name:asc">Name: A–Z</SelectItem>
                <SelectItem value="name:desc">Name: Z–A</SelectItem>
                <SelectItem value="activity:desc">Recent activity</SelectItem>
              </SelectContent>
            </Select>
            <Select
              value={String(query.pageSize)}
              onValueChange={(value) =>
                onQueryChange({ pageSize: Number(value) as DealershipQuery['pageSize'], page: 1 })
              }
            >
              <SelectTrigger className="w-[105px]" aria-label="Rows per page">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="25">25 rows</SelectItem>
                <SelectItem value="50">50 rows</SelectItem>
                <SelectItem value="100">100 rows</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </div>
      </CardHeader>
      <CardContent className="p-0">
        <div className={isFetching ? 'overflow-x-auto opacity-65' : 'overflow-x-auto'}>
          <Table>
            <TableHeader>
              {table.getHeaderGroups().map((group) => (
                <TableRow key={group.id}>
                  {group.headers.map((header) => (
                    <TableHead key={header.id} className="whitespace-nowrap">
                      {header.isPlaceholder
                        ? null
                        : flexRender(header.column.columnDef.header, header.getContext())}
                    </TableHead>
                  ))}
                </TableRow>
              ))}
            </TableHeader>
            <TableBody>
              {table.getRowModel().rows.length ? (
                table.getRowModel().rows.map((row) => (
                  <TableRow key={row.id}>
                    {row.getVisibleCells().map((cell) => (
                      <TableCell key={cell.id} className="whitespace-nowrap">
                        {flexRender(cell.column.columnDef.cell, cell.getContext())}
                      </TableCell>
                    ))}
                  </TableRow>
                ))
              ) : (
                <TableRow>
                  <TableCell colSpan={columns.length} className="h-44 text-center">
                    <p className="font-medium">No dealerships match this view</p>
                    <p className="mt-1 text-xs text-muted-foreground">
                      Try another status, plan or search. Soft-deleted tenants show only under their
                      own status.
                    </p>
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </div>
        <TablePagination
          page={query.page}
          pageSize={query.pageSize}
          total={data.total}
          onPageChange={(page) => onQueryChange({ page })}
        />
      </CardContent>
    </Card>
  );
}

// ---------------------------------------------------------------- page

export function DealershipWorkspace({ spec }: { spec: PageSpec }) {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const queryClient = useQueryClient();
  usePlatformRealtimeInvalidation([
    { resource: 'dealerships', queryKeys: [['platform-dealerships']] },
  ]);
  const [query, setQuery] = useState<DealershipQuery>(() => parseDealershipQuery(searchParams));
  const [provisionOpen, setProvisionOpen] = useState(false);
  const [created, setCreated] = useState<{ inviteStatus: 'SENT' | 'FAILED'; id: string } | null>(
    null,
  );
  const [statusAction, setStatusAction] = useState<StatusAction | null>(null);
  const debouncedSearch = useDebouncedValue(query.search, 300);
  const debouncedState = useDebouncedValue(query.state, 300);
  const requestQuery = useMemo(
    () => ({ ...query, search: debouncedSearch, state: debouncedState }),
    [debouncedSearch, debouncedState, query],
  );
  const dealerships = useQuery({
    queryKey: ['platform-dealerships', requestQuery],
    queryFn: ({ signal }) => fetchDealerships(requestQuery, signal),
    placeholderData: keepPreviousData,
  });
  const changeQuery = useCallback(
    (next: Partial<DealershipQuery>) => {
      setQuery((current) => {
        const updated = { ...current, ...next };
        replaceQueryString(pathname, toDealershipQueryString(updated));
        return updated;
      });
    },
    [pathname],
  );

  if (dealerships.isPending) return <DealershipWorkspaceSkeleton />;
  if (dealerships.isError || !dealerships.data)
    return (
      <PageShell>
        <PageHeader spec={{ ...spec, primaryAction: undefined }} />
        <ErrorState
          title="Dealerships could not be loaded"
          description="A Super Admin session with a verified authenticator code is required."
          onRetry={() => void dealerships.refetch()}
        />
      </PageShell>
    );

  return (
    <PageShell>
      <PageHeader
        spec={{ ...spec, primaryAction: undefined }}
        actions={
          <Button onClick={() => setProvisionOpen(true)}>
            <Plus className="size-4" />
            Create dealership
          </Button>
        }
      />
      {created ? (
        <Alert variant={created.inviteStatus === 'FAILED' ? 'destructive' : 'default'}>
          <AlertTitle>Dealership created</AlertTitle>
          <AlertDescription>
            {created.inviteStatus === 'SENT'
              ? 'The Business Owner invitation was emailed. CRM access stays closed until they set a password, enrol MFA, submit onboarding and you approve it.'
              : 'The tenant exists, but the invitation email could not be sent. Resend it from Business Owners.'}{' '}
            <Link className="font-medium underline" href={`/super-admin/dealerships/${created.id}`}>
              Open dealership
            </Link>
          </AlertDescription>
        </Alert>
      ) : null}
      <DealershipStatusSummary
        kpis={dealerships.data.kpis}
        status={query.status}
        onStatus={(status) => changeQuery({ status, page: 1 })}
      />
      <DealershipTable
        data={dealerships.data}
        query={query}
        onQueryChange={changeQuery}
        isFetching={dealerships.isFetching}
        onStatusAction={setStatusAction}
      />
      <ProvisionDealershipDialog
        open={provisionOpen}
        onOpenChange={setProvisionOpen}
        onProvisioned={(inviteStatus, id) => {
          setCreated({ inviteStatus, id });
          void queryClient.invalidateQueries({ queryKey: ['platform-dealerships'] });
        }}
      />
      <TenantStatusDialog
        action={statusAction}
        onOpenChange={(open) => !open && setStatusAction(null)}
      />
    </PageShell>
  );
}
