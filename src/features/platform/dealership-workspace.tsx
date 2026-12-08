'use client';

import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { flexRender, getCoreRowModel, useReactTable, type ColumnDef } from '@tanstack/react-table';
import {
  AlertTriangle,
  Building2,
  CheckCircle2,
  Clock3,
  Download,
  LifeBuoy,
  MoreHorizontal,
  PauseCircle,
  PlayCircle,
  Plus,
  RotateCcw,
  Search,
  ShieldAlert,
  Trash2,
  X,
} from 'lucide-react';
import Link from 'next/link';
import { usePathname, useSearchParams } from 'next/navigation';
import { useCallback, useMemo, useState } from 'react';
import { DateRangeField } from '@/components/shared/date-range-dialog';
import { FilterMetricCard, type FilterMetric } from '@/components/shared/filter-metric-card';
import { FormDialog, FormDialogField, FormDialogSection } from '@/components/shared/form-dialog';
import { kpiGridColumns } from '@/components/shared/kpi-grid';
import { ErrorState } from '@/components/shared/page-states';
import { platformLoadError } from './platform-load-error';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { TablePagination } from '@/components/shared/table-pagination';
import { UnderlineTabs } from '@/components/shared/underline-tabs';
import { DealershipWorkspaceSkeleton } from '@/components/skeletons';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader } from '@/components/ui/card';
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
  fetchAllDealershipsForExport,
  fetchDealerships,
  provisionDealership,
  provisionErrorMessages,
  setTenantStatus,
  tenantStatusErrorMessages,
  type DealershipKpis,
  type DealershipRecord,
  type DealershipViewCounts,
  type ProvisionInput,
} from './dealership-api';
import {
  dealershipStatuses,
  dealershipViews,
  dealershipViewValues,
  parseDealershipQuery,
  toDealershipQueryString,
  toOrganizationSlug,
  type DealershipQuery,
  type DealershipStatus,
  type DealershipView,
} from './dealership-query';
import {
  CreditsCell,
  DealershipPeekSheet,
  downloadDealershipCsv,
  PlanCell,
  SeatsCell,
  StatusCell,
  UsageCell,
} from './dealership-list-parts';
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

const viewLabels: Record<DealershipView, string> = {
  all: 'All',
  attention: 'Needs attention',
  healthy: 'Healthy',
  quiet: 'Going quiet',
  'low-credits': 'Low Credits',
  onboarding: 'Onboarding & review',
  suspended: 'Suspended',
};

/**
 * Headline KPI filter tiles: pressing a tile filters the table, pressing it again clears it.
 */
function DealershipStatusSummary({
  kpis,
  viewCounts,
  status,
  view,
  onSelectStatus,
  onSelectView,
  onResetAll,
}: {
  kpis: DealershipKpis;
  viewCounts: DealershipViewCounts;
  status: DealershipStatus;
  view: DealershipView;
  onSelectStatus: (status: DealershipStatus) => void;
  onSelectView: (view: DealershipView) => void;
  onResetAll: () => void;
}) {
  const pick = (next: DealershipStatus) => onSelectStatus(status === next ? 'all' : next);
  const nonDeletedTotal = viewCounts.ALL;
  const shareOf = (count: number) =>
    nonDeletedTotal ? Math.round((count / nonDeletedTotal) * 100) : 0;
  const cards: Array<{
    key: string;
    metric: FilterMetric;
    active: boolean;
    onSelect: () => void;
  }> = [
    {
      key: 'total',
      metric: {
        label: 'Total dealerships',
        value: nonDeletedTotal,
        icon: Building2,
        chip: 'bg-blue-50 text-blue-600',
        rate: 100,
        helper: kpis.soft_deleted
          ? `excl. ${kpis.soft_deleted} soft deleted`
          : 'all active & onboarding',
        good: true,
        neutral: true,
      },
      active: view === 'all' && status === 'all',
      onSelect: onResetAll,
    },
    {
      key: 'active',
      metric: {
        label: 'Live on CRM',
        value: kpis.active,
        icon: CheckCircle2,
        chip: 'bg-emerald-50 text-emerald-600',
        rate: shareOf(kpis.active),
        helper: 'of active directory',
        good: true,
      },
      active: status === 'active' && view === 'all',
      onSelect: () => pick('active'),
    },
    {
      key: 'under-review',
      metric: {
        label: 'Waiting review',
        value: kpis.under_review,
        icon: Clock3,
        chip: 'bg-amber-50 text-amber-600',
        rate: shareOf(kpis.under_review),
        helper: 'awaiting approval',
        good: kpis.under_review === 0,
        neutral: true,
      },
      active: status === 'under-review' && view === 'all',
      onSelect: () => pick('under-review'),
    },
    {
      key: 'attention',
      metric: {
        label: 'Needs attention',
        value: viewCounts.ATTENTION,
        icon: AlertTriangle,
        chip: 'bg-rose-50 text-rose-600',
        rate: shareOf(viewCounts.ATTENTION),
        helper: 'errors, quiet or low credits',
        good: viewCounts.ATTENTION === 0,
      },
      active: view === 'attention',
      onSelect: () => onSelectView(view === 'attention' ? 'all' : 'attention'),
    },
  ];
  return (
    <div className={cn('grid gap-2.5', kpiGridColumns(cards.length))}>
      {cards.map((entry) => (
        <FilterMetricCard
          key={entry.key}
          card={entry.metric}
          active={entry.active}
          onSelect={entry.onSelect}
        />
      ))}
    </div>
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
    <FormDialog
      open={open}
      onOpenChange={onOpenChange}
      size="xl"
      title="Create dealership"
      description="Creates an isolated tenant in Onboarding and emails its first Business Owner a one-time setup link to set a password, enrol TOTP MFA, and submit company details."
      pending={mutation.isPending}
      submitLabel="Create dealership & invite owner"
      pendingLabel="Creating and inviting…"
      submitDisabled={form.organizationSlug.length < 3 || !callingPriceValid(price)}
      errorTitle="Dealership was not created"
      error={
        mutation.isError
          ? platformErrorText(
              mutation.error,
              provisionErrorMessages,
              'Nothing was created. Check the fields and try again.',
            )
          : undefined
      }
      onSubmit={(event) => {
        event.preventDefault();
        mutation.mutate(form);
      }}
    >
      <FormDialogSection title="Organization">
        <FormDialogField label="Dealership name" required>
          <Input
            value={form.organizationName}
            placeholder="e.g. Apex Motors Bengaluru"
            onChange={(event) => {
              const value = event.target.value;
              setForm((current) => ({
                ...current,
                organizationName: value,
                organizationSlug: slugEdited ? current.organizationSlug : toOrganizationSlug(value),
              }));
            }}
            required
            minLength={2}
            maxLength={160}
          />
        </FormDialogField>
        <FormDialogField
          label="Tenant slug"
          required
          hint="Permanent lowercase identifier. Check it before creating."
        >
          <Input
            value={form.organizationSlug}
            placeholder="apex-motors-bengaluru"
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
        </FormDialogField>
        <FormDialogField label="Legal name" optional>
          <Input
            value={form.legalName}
            placeholder="Registered entity name"
            onChange={(event) => set('legalName')(event.target.value)}
            maxLength={200}
          />
        </FormDialogField>
        <FormDialogField label="GST number" optional>
          <Input
            value={form.gstNumber}
            placeholder="29ABCDE1234F1Z5"
            onChange={(event) => set('gstNumber')(event.target.value.toUpperCase())}
            maxLength={15}
            pattern="[0-9]{2}[A-Za-z]{5}[0-9]{4}[A-Za-z][1-9A-Za-z]Z[0-9A-Za-z]"
            className="uppercase"
          />
        </FormDialogField>
        <FormDialogField label="Primary email" optional>
          <Input
            type="email"
            value={form.contactEmail}
            placeholder="contact@dealership.com"
            onChange={(event) => set('contactEmail')(event.target.value)}
            maxLength={254}
          />
        </FormDialogField>
        <FormDialogField label="Primary phone" optional>
          <Input
            type="tel"
            value={form.primaryPhone}
            placeholder="+91 98765 43210"
            onChange={(event) => set('primaryPhone')(event.target.value)}
            maxLength={20}
          />
        </FormDialogField>
        <div className="grid items-start gap-3 sm:col-span-2 sm:grid-cols-3">
          <FormDialogField label="Country" optional>
            <Input
              value={form.country}
              onChange={(event) => set('country')(event.target.value)}
              maxLength={80}
            />
          </FormDialogField>
          <FormDialogField label="State" optional>
            <Input
              value={form.state}
              placeholder="e.g. Karnataka"
              onChange={(event) => set('state')(event.target.value)}
              maxLength={80}
            />
          </FormDialogField>
          <FormDialogField label="City" optional>
            <Input
              value={form.city}
              placeholder="e.g. Bengaluru"
              onChange={(event) => set('city')(event.target.value)}
              maxLength={80}
            />
          </FormDialogField>
        </div>
      </FormDialogSection>

      <FormDialogSection
        title="Initial Business Owner"
        description="Must set a password and complete TOTP MFA before onboarding opens."
      >
        <div className="grid items-start gap-3 sm:col-span-2 sm:grid-cols-3">
          <FormDialogField label="Owner name" required>
            <Input
              value={form.ownerName}
              placeholder="Full name"
              onChange={(event) => set('ownerName')(event.target.value)}
              required
              minLength={2}
              maxLength={160}
              autoComplete="off"
            />
          </FormDialogField>
          <FormDialogField label="Owner email" required>
            <Input
              type="email"
              value={form.ownerEmail}
              placeholder="owner@dealership.com"
              onChange={(event) => set('ownerEmail')(event.target.value)}
              required
              maxLength={254}
              autoComplete="off"
            />
          </FormDialogField>
          <FormDialogField label="Owner phone" optional>
            <Input
              type="tel"
              value={form.ownerPhone}
              placeholder="+91 98765 43210"
              onChange={(event) => set('ownerPhone')(event.target.value)}
              maxLength={20}
            />
          </FormDialogField>
        </div>
      </FormDialogSection>

      <FormDialogSection
        title="Plan & modules"
        description="The plan's modules become this dealership's starting entitlements. You can override single modules later."
      >
        <FormDialogField label="Initial plan" optional className="sm:col-span-2">
          <Select
            value={form.planId || 'none'}
            onValueChange={(value) => set('planId')(value === 'none' ? '' : value)}
          >
            <SelectTrigger className="bg-white">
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
        </FormDialogField>
        {voiceCallingEnabled ? (
          <div className="sm:col-span-2">
            <CallingPriceFields value={price} onChange={setPrice} idPrefix="new-tenant-price" />
          </div>
        ) : null}
      </FormDialogSection>

      <FormDialogSection
        title="Dealer details"
        description="Optional; the owner confirms these during onboarding."
      >
        <div className="grid items-start gap-3 sm:col-span-2 sm:grid-cols-3">
          <FormDialogField label="OEM / brand" optional>
            <Input
              value={form.dealerOem}
              placeholder="e.g. Hyundai, Tata, Kia"
              onChange={(event) => set('dealerOem')(event.target.value)}
              maxLength={120}
            />
          </FormDialogField>
          <FormDialogField label="Dealer code" optional>
            <Input
              value={form.dealerCode}
              placeholder="Optional OEM code"
              onChange={(event) => set('dealerCode')(event.target.value)}
              maxLength={60}
            />
          </FormDialogField>
          <FormDialogField
            label="Sales contact"
            optional
            hint="Who at Go Digital Marketing owns this account."
          >
            <Input
              value={form.salesContact}
              placeholder="Account manager"
              onChange={(event) => set('salesContact')(event.target.value)}
              maxLength={160}
            />
          </FormDialogField>
        </div>
        <FormDialogField label="Notes" optional className="sm:col-span-2">
          <Textarea
            value={form.notes}
            placeholder="Internal onboarding notes (optional)"
            onChange={(event) => set('notes')(event.target.value)}
            maxLength={1000}
            rows={2}
          />
        </FormDialogField>
      </FormDialogSection>
    </FormDialog>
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
  onPeek,
}: {
  data: Awaited<ReturnType<typeof fetchDealerships>>;
  query: DealershipQuery;
  onQueryChange: (next: Partial<DealershipQuery>) => void;
  isFetching: boolean;
  onStatusAction: (action: StatusAction) => void;
  onPeek: (record: DealershipRecord) => void;
}) {
  const maxCredits = Math.max(1, ...data.records.map((record) => record.credit_balance));
  const [exporting, setExporting] = useState(false);
  const exportCsv = async () => {
    setExporting(true);
    try {
      downloadDealershipCsv(await fetchAllDealershipsForExport(query));
    } catch {
      toast.add({ title: 'The export could not be built. Try again.', type: 'error' });
    } finally {
      setExporting(false);
    }
  };
  const plans = useQuery({
    queryKey: ['platform-active-plans'],
    queryFn: ({ signal }) => fetchActivePlans(signal),
  });
  const hasFilters = Boolean(
    query.view !== 'all' ||
    query.status !== 'all' ||
    query.plan ||
    query.state ||
    query.search ||
    query.createdFrom ||
    query.createdTo,
  );
  const columns = useMemo<ColumnDef<DealershipRecord>[]>(
    () => [
      {
        id: 'name',
        header: 'Dealership',
        cell: ({ row }) => (
          <div className="max-w-[205px]">
            <Link
              className="block truncate font-semibold text-blue-700 hover:underline"
              title={row.original.name}
              href={`/super-admin/dealerships/${row.original.id}`}
            >
              {row.original.name}
            </Link>
            <p
              className="truncate font-mono text-[10px] text-muted-foreground"
              title={`${row.original.slug}${row.original.state ? ` · ${row.original.state}` : ''}`}
            >
              {row.original.slug}
              {row.original.state ? ` · ${row.original.state}` : ''}
            </p>
          </div>
        ),
      },
      {
        id: 'owner',
        header: 'Business Owner',
        cell: ({ row }) =>
          row.original.owner ? (
            <div className="max-w-[165px]">
              <p className="truncate font-medium text-heading" title={row.original.owner.full_name}>
                {row.original.owner.full_name}
              </p>
              <p
                className="truncate text-[11px] text-muted-foreground"
                title={row.original.owner.email}
              >
                {row.original.owner.email}
              </p>
            </div>
          ) : (
            <span className="text-[11px] text-muted-foreground">Not assigned</span>
          ),
      },
      {
        id: 'usage',
        header: 'Usage',
        cell: ({ row }) => <UsageCell record={row.original} />,
      },
      {
        id: 'seats',
        header: 'Seats',
        cell: ({ row }) => <SeatsCell record={row.original} />,
      },
      {
        id: 'plan',
        header: 'Plan',
        cell: ({ row }) => <PlanCell record={row.original} />,
      },
      {
        id: 'credits',
        header: 'Credits',
        cell: ({ row }) => <CreditsCell record={row.original} max={maxCredits} />,
      },
      {
        id: 'status',
        header: 'Status',
        cell: ({ row }) => <StatusCell record={row.original} />,
      },
      {
        id: 'activity',
        header: 'Activity',
        cell: ({ row }) => (
          <div className="text-[11px] leading-4 tabular-nums">
            <p className="text-heading-soft">
              {row.original.last_activity_at
                ? dateTimeFormat.format(new Date(row.original.last_activity_at))
                : 'No activity yet'}
            </p>
            <p className="mt-0.5 text-[10px] text-muted-foreground">
              Created {dateFormat.format(new Date(row.original.created_at))}
            </p>
          </div>
        ),
      },
      {
        id: 'action',
        header: () => <span className="sr-only">Actions</span>,
        cell: ({ row }) => (
          <div className="flex items-center justify-end gap-1">
            {row.original.status === 'UNDER_REVIEW' ? (
              <Button
                asChild
                size="sm"
                variant="outline"
                className="h-7 border-amber-200 bg-amber-50/70 px-2 text-[11px] font-semibold text-amber-800 hover:bg-amber-100"
              >
                <Link
                  href={`/super-admin/onboarding-reviews?q=${encodeURIComponent(row.original.name)}`}
                >
                  Review
                </Link>
              </Button>
            ) : null}
            <RowActions record={row.original} onStatusAction={onStatusAction} />
          </div>
        ),
      },
    ],
    [onStatusAction, maxCredits],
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
    <div className="space-y-4">
      <UnderlineTabs
        ariaLabel="Dealership quick views"
        value={query.view}
        onValueChange={(view) =>
          onQueryChange({ view: view as DealershipView, status: 'all', page: 1 })
        }
        tabs={dealershipViews.map((view) => ({
          value: view,
          label: viewLabels[view],
          count: data.viewCounts[dealershipViewValues[view] as keyof typeof data.viewCounts],
        }))}
        rightSlot={
          <>
            {hasFilters ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-8 gap-1 px-2.5 text-xs text-muted-foreground hover:text-heading"
                onClick={() =>
                  onQueryChange({
                    view: 'all',
                    status: 'all',
                    plan: '',
                    state: '',
                    search: '',
                    createdFrom: '',
                    createdTo: '',
                    page: 1,
                  })
                }
              >
                <X className="size-3.5" /> Clear filters
              </Button>
            ) : null}
            <Button
              variant="outline"
              size="sm"
              className="h-8 gap-1.5 bg-white text-xs"
              onClick={() => void exportCsv()}
              disabled={exporting}
            >
              <Download className="size-3.5" />
              {exporting ? 'Exporting…' : 'Export CSV'}
            </Button>
          </>
        }
      />
      <Card className="sales-consultant-list-card overflow-hidden border-slate-200/90 shadow-none">
        <CardHeader className="border-b border-slate-100 bg-white p-4">
          <div className="grid grid-cols-2 items-end gap-2.5 sm:grid-cols-3 lg:grid-cols-[1.5fr_1fr_.9fr_.8fr_1.1fr_1fr]">
            <label className="col-span-2 grid min-w-0 gap-1 text-[10px] font-medium text-label sm:col-span-3 lg:col-span-1">
              Search
              <div className="relative">
                <Search className="absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input
                  value={query.search}
                  onChange={(event) => onQueryChange({ search: event.target.value, page: 1 })}
                  className="h-8 bg-white pl-8 text-[10px]"
                  placeholder="Name, slug, email or phone…"
                  aria-label="Search dealerships"
                />
              </div>
            </label>
            <label className="grid min-w-0 gap-1 text-[10px] font-medium text-label">
              Status
              <Select
                value={query.status}
                onValueChange={(status) =>
                  // Picking a status goes back to the All tab, so the two never contradict.
                  onQueryChange({ status: status as DealershipStatus, view: 'all', page: 1 })
                }
              >
                <SelectTrigger aria-label="Status">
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
            </label>
            <label className="grid min-w-0 gap-1 text-[10px] font-medium text-label">
              Plan
              <Select
                value={query.plan || 'all'}
                onValueChange={(plan) =>
                  onQueryChange({ plan: plan === 'all' ? '' : plan, page: 1 })
                }
              >
                <SelectTrigger aria-label="Plan">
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
            </label>
            <label className="grid min-w-0 gap-1 text-[10px] font-medium text-label">
              State
              <Input
                value={query.state}
                onChange={(event) => onQueryChange({ state: event.target.value, page: 1 })}
                placeholder="All states"
                aria-label="State or region"
              />
            </label>
            <div className="grid min-w-0 gap-1 text-[10px] font-medium text-label">
              Created date
              <DateRangeField
                value={{ from: query.createdFrom, to: query.createdTo }}
                pastOnly
                title="Created date range"
                description="Show dealerships created in this period (IST)."
                placeholder="All dates"
                className="h-8 px-2.5 text-[10px]"
                onApply={(range) =>
                  onQueryChange({ createdFrom: range.from, createdTo: range.to, page: 1 })
                }
              />
            </div>
            <label className="grid min-w-0 gap-1 text-[10px] font-medium text-label">
              Sort by
              <Select
                value={query.sort}
                onValueChange={(sort) =>
                  onQueryChange({ sort: sort as DealershipQuery['sort'], page: 1 })
                }
              >
                <SelectTrigger aria-label="Sort">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="created:desc">Created: newest</SelectItem>
                  <SelectItem value="created:asc">Created: oldest</SelectItem>
                  <SelectItem value="name:asc">Name: A–Z</SelectItem>
                  <SelectItem value="name:desc">Name: Z–A</SelectItem>
                  <SelectItem value="activity:desc">Recent activity</SelectItem>
                  <SelectItem value="health:asc">Health: worst first</SelectItem>
                  <SelectItem value="credits:asc">Credits: lowest first</SelectItem>
                  <SelectItem value="credits:desc">Credits: highest first</SelectItem>
                  <SelectItem value="users:desc">Users: most first</SelectItem>
                </SelectContent>
              </Select>
            </label>
          </div>
        </CardHeader>
        <CardContent className="p-0">
          <div className={isFetching ? 'overflow-x-auto opacity-65' : 'overflow-x-auto'}>
            <Table className="[&_th]:px-2.5 [&_td]:px-2.5 [&_th:first-child]:pl-4 [&_td:first-child]:pl-4 [&_th:last-child]:pr-4 [&_td:last-child]:pr-4">
              <TableHeader>
                {table.getHeaderGroups().map((group) => (
                  <TableRow key={group.id} className="hover:bg-transparent">
                    {group.headers.map((header) => (
                      <TableHead
                        key={header.id}
                        className={cn(
                          'whitespace-nowrap uppercase',
                          header.column.id === 'action' && 'w-px text-right',
                        )}
                      >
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
                    <TableRow
                      key={row.id}
                      className="cursor-pointer"
                      onClick={(event) => {
                        // Links, buttons and the row menu keep their own click.
                        if ((event.target as HTMLElement).closest('a,button,[role="menuitem"]'))
                          return;
                        onPeek(row.original);
                      }}
                    >
                      {row.getVisibleCells().map((cell) => (
                        <TableCell
                          key={cell.id}
                          className={cn(
                            cell.column.id !== 'name' &&
                              cell.column.id !== 'owner' &&
                              'whitespace-nowrap',
                          )}
                        >
                          {flexRender(cell.column.columnDef.cell, cell.getContext())}
                        </TableCell>
                      ))}
                    </TableRow>
                  ))
                ) : (
                  <TableRow>
                    <TableCell colSpan={columns.length} className="h-44 text-center">
                      <p className="text-sm font-semibold text-heading">
                        No dealerships match this view
                      </p>
                      <p className="mt-1 text-xs text-muted-foreground">
                        Try clearing filters or picking another status. Soft-deleted tenants appear
                        only under Soft deleted.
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
            onPageSizeChange={(pageSize) =>
              onQueryChange({ pageSize: pageSize as DealershipQuery['pageSize'], page: 1 })
            }
          />
        </CardContent>
      </Card>
    </div>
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
  const [peek, setPeek] = useState<DealershipRecord | null>(null);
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
  if (dealerships.isError || !dealerships.data) {
    const loadError = platformLoadError(dealerships.error, dealerships.errorUpdatedAt);
    return (
      <PageShell>
        <PageHeader spec={{ ...spec, primaryAction: undefined }} />
        <ErrorState
          title="Dealerships could not be loaded"
          description={loadError.description}
          reference={loadError.reference}
          onRetry={() => void dealerships.refetch()}
        />
      </PageShell>
    );
  }

  return (
    <PageShell className="pb-8">
      <PageHeader
        spec={{ ...spec, primaryAction: undefined }}
        description="Monitor dealership health, onboarding progress, plan capacity, Credits, and activity across the platform."
        actionsPlacement="top"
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
        viewCounts={dealerships.data.viewCounts}
        status={query.status}
        view={query.view}
        onSelectStatus={(status) => changeQuery({ status, view: 'all', page: 1 })}
        onSelectView={(view) => changeQuery({ view, status: 'all', page: 1 })}
        onResetAll={() => changeQuery({ view: 'all', status: 'all', page: 1 })}
      />
      <DealershipTable
        data={dealerships.data}
        query={query}
        onQueryChange={changeQuery}
        isFetching={dealerships.isFetching}
        onStatusAction={setStatusAction}
        onPeek={setPeek}
      />
      <DealershipPeekSheet
        record={peek}
        onOpenChange={(open) => !open && setPeek(null)}
        actions={
          peek ? (
            <RowActions
              record={peek}
              onStatusAction={(action) => {
                setPeek(null);
                setStatusAction(action);
              }}
            />
          ) : null
        }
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
