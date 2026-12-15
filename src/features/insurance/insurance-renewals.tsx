'use client';

import { keepPreviousData, useQuery } from '@tanstack/react-query';
import {
  BadgeIndianRupee,
  CalendarClock,
  CircleAlert,
  MoreHorizontal,
  Percent,
  PhoneCall,
  RefreshCcw,
  Search,
  X,
} from 'lucide-react';
import Link from 'next/link';
import { usePathname, useSearchParams } from 'next/navigation';
import { useState } from 'react';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { FormDialog, FormDialogField, FormDialogSection } from '@/components/shared/form-dialog';
import { KpiGrid } from '@/components/shared/kpi-grid';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { ErrorState } from '@/components/shared/page-states';
import { TablePagination } from '@/components/shared/table-pagination';
import { UnderlineTabs } from '@/components/shared/underline-tabs';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { DatePickerInput } from '@/components/ui/date-picker-input';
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
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Textarea } from '@/components/ui/textarea';
import { useDebouncedValue } from '@/hooks/use-debounced-value';
import type { PageSpec } from '@/lib/domain';
import { customerDetailHref } from '@/lib/navigation/record-links';
import { replaceQueryString } from '@/lib/navigation/replace-query-string';
import { retryRpcRead } from '@/lib/supabase/read-rpc';
import { cn } from '@/lib/utils';
import {
  fetchInsuranceInsurers,
  fetchInsuranceRenewals,
  renewalStatusLabels,
  renewalViewLabels,
  renewalViews,
  rupees,
  updateInsuranceRenewal,
  type InsuranceRenewalRow,
  type RenewalAction,
  type RenewalStatus,
  type RenewalView,
} from './insurance-api';
import { dateOnly, numberOrNull, todayIso, useInsuranceAction } from './insurance-case-shared';

// Renewals (owner plan 2026-12-15): own-damage covers ending soon. The owner of the case calls
// the customer, sends a renewal quote, and records the renewal or why it was lost. Only the
// Insurance Manager can reopen a decided renewal.

type RenewalQuery = {
  view: RenewalView;
  branchId: string;
  search: string;
  page: number;
  pageSize: 25 | 50 | 100;
};

const statusVariant: Record<
  RenewalStatus,
  'warning' | 'info' | 'violet' | 'success' | 'secondary'
> = {
  DUE: 'warning',
  CONTACTED: 'info',
  QUOTED: 'violet',
  RENEWED: 'success',
  LOST: 'secondary',
};

const emptyText: Record<RenewalView, string> = {
  DUE_30: 'No own-damage cover ends in the next 30 days.',
  DUE_60: 'Nothing is due in 31 to 60 days.',
  OVERDUE: 'No renewal is past its due date.',
  RENEWED: 'No renewals won yet.',
  LOST: 'No renewals lost.',
  ALL: 'No renewals match these filters.',
};

const lostReasons = ['Renewed elsewhere', 'Car sold', 'Not reachable', 'Price', 'Other'] as const;

function parseQuery(params: URLSearchParams): RenewalQuery {
  const view = params.get('view') ?? '';
  const size = Number(params.get('size'));
  return {
    view: (renewalViews as readonly string[]).includes(view) ? (view as RenewalView) : 'DUE_30',
    branchId: params.get('branch') ?? '',
    search: params.get('q') ?? '',
    page: Math.max(1, Number(params.get('page')) || 1),
    pageSize: size === 50 || size === 100 ? size : 25,
  };
}

function toQueryString(query: RenewalQuery) {
  const params = new URLSearchParams();
  params.set('view', query.view);
  if (query.branchId) params.set('branch', query.branchId);
  if (query.search) params.set('q', query.search);
  if (query.page > 1) params.set('page', String(query.page));
  if (query.pageSize !== 25) params.set('size', String(query.pageSize));
  return params.toString();
}

function daysLabel(days: number) {
  if (days === 0) return 'today';
  if (days > 0) return `in ${days} ${days === 1 ? 'day' : 'days'}`;
  const late = Math.abs(days);
  return `${late} ${late === 1 ? 'day' : 'days'} late`;
}

/** The day a renewed own-damage cover ends: one year after the old one. */
function oneYearAfter(date: string) {
  const [y, m, d] = date.split('-').map(Number);
  if (!y || !m || !d) return '';
  return new Date(Date.UTC(y + 1, m - 1, d)).toISOString().slice(0, 10);
}

function plusDays(date: string, days: number) {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

type Dialog = { action: Exclude<RenewalAction, 'REOPEN'>; row: InsuranceRenewalRow };

export function InsuranceRenewals({ spec }: { spec: PageSpec }) {
  const session = useWorkspaceSession();
  const scope = workspaceQueryScope(session);
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const role = pathname.split('/')[1] ?? 'insurance';
  const [query, setQuery] = useState(() => parseQuery(new URLSearchParams(searchParams)));
  const [searchText, setSearchText] = useState(query.search);
  const search = useDebouncedValue(searchText, 300);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const effective = { ...query, search, page: search === query.search ? query.page : 1 };

  const page = useQuery({
    queryKey: [
      'insurance-renewals',
      ...scope,
      effective.view,
      effective.branchId,
      effective.search,
      effective.page,
      effective.pageSize,
    ],
    queryFn: ({ signal }) => fetchInsuranceRenewals(effective, signal),
    placeholderData: keepPreviousData,
    retry: retryRpcRead,
  });
  const insurers = useQuery({
    queryKey: ['insurance-insurers', ...scope, false],
    queryFn: ({ signal }) => fetchInsuranceInsurers(false, signal),
    staleTime: 5 * 60_000,
    enabled: dialog?.action === 'QUOTE' || dialog?.action === 'RENEWED',
  });
  const reopen = useInsuranceAction(updateInsuranceRenewal, 'Renewal reopened');

  const change = (next: Partial<RenewalQuery>) => {
    const updated = { ...effective, page: 1, ...next };
    setQuery(updated);
    replaceQueryString(pathname, toQueryString(updated));
  };

  const header = <PageHeader spec={{ ...spec, primaryAction: undefined }} />;
  if (page.isPending)
    return (
      <PageShell>
        {header}
        <Skeleton className="h-10 rounded-lg" />
        <Skeleton className="h-28 rounded-xl" />
        <Skeleton className="h-96 rounded-xl" />
      </PageShell>
    );
  if (page.isError || !page.data)
    return (
      <PageShell>
        {header}
        <ErrorState
          title="Renewals could not be loaded"
          description="Try again. If it keeps failing, your Insurance permission or branch may have changed."
          reference="GDM-INSURANCE-RENEWALS"
          onRetry={() => void page.refetch()}
          retrying={page.isFetching}
        />
      </PageShell>
    );

  const data = page.data;
  const rows = data.rows;
  const filtersOn = Boolean(query.branchId || searchText);
  const insurerNames = (insurers.data?.rows ?? []).map((insurer) => insurer.name);

  return (
    <PageShell>
      {header}
      <UnderlineTabs
        ariaLabel="Renewal lists"
        value={query.view}
        onValueChange={(view) => change({ view })}
        tabs={renewalViews.map((view) => ({
          value: view,
          label: renewalViewLabels[view],
          count: data.view_counts[view] ?? 0,
        }))}
        rightSlot={
          filtersOn ? (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setSearchText('');
                change({ branchId: '', search: '' });
              }}
            >
              Clear filters
            </Button>
          ) : null
        }
      />
      <KpiGrid
        metrics={[
          {
            label: 'Due in 30 days',
            value: String(data.kpis.due_30),
            helper: 'Own-damage cover ending soon',
            icon: CalendarClock,
            tone: 'bg-amber-50 text-amber-700',
          },
          {
            label: 'Overdue',
            value: String(data.kpis.overdue),
            helper: 'Cover ended, not renewed',
            icon: CircleAlert,
            tone: 'bg-rose-50 text-rose-700',
          },
          {
            label: 'Contacted',
            value: String(data.kpis.contacted),
            helper: 'Customer called or messaged',
            icon: PhoneCall,
            tone: 'bg-blue-50 text-blue-700',
          },
          {
            label: 'Renewed',
            value: String(data.kpis.renewed),
            helper: 'Renewed through the desk',
            icon: RefreshCcw,
            tone: 'bg-emerald-50 text-emerald-700',
          },
          {
            label: 'Renewal rate',
            value: data.kpis.renewal_rate === null ? '—' : `${data.kpis.renewal_rate}%`,
            helper: 'Renewed of renewed plus lost',
            icon: Percent,
            tone: 'bg-indigo-50 text-indigo-700',
          },
          {
            label: 'Premium renewed',
            value: rupees(data.kpis.renewed_premium),
            helper: 'Total renewal premium',
            icon: BadgeIndianRupee,
            tone: 'bg-violet-50 text-violet-700',
          },
        ]}
      />

      <Card className="sales-consultant-list-card border-slate-200/90 shadow-none">
        <CardContent className="p-4">
          <div
            className={cn(
              'grid grid-cols-1 items-end gap-3',
              data.branches.length > 1 && 'sm:grid-cols-[2fr_1fr]',
            )}
          >
            <label className="grid min-w-0 gap-1.5 text-xs font-medium text-label">
              Search
              <div className="relative">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input
                  className="h-9 bg-white pr-8 pl-8 text-xs"
                  placeholder="Customer, phone, policy or booking no."
                  value={searchText}
                  onChange={(event) => setSearchText(event.target.value)}
                />
                {searchText ? (
                  <button
                    type="button"
                    aria-label="Clear search"
                    onClick={() => setSearchText('')}
                    className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
                  >
                    <X className="size-3.5" />
                  </button>
                ) : null}
              </div>
            </label>
            {data.branches.length > 1 ? (
              <label className="grid min-w-0 gap-1.5 text-xs font-medium text-label">
                Branch
                <Select
                  value={query.branchId || 'all'}
                  onValueChange={(value) => change({ branchId: value === 'all' ? '' : value })}
                >
                  <SelectTrigger className="h-9 w-full bg-white text-xs" aria-label="Branch">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">All my branches</SelectItem>
                    {data.branches.map((branch) => (
                      <SelectItem key={branch.id} value={branch.id}>
                        {branch.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </label>
            ) : null}
          </div>
        </CardContent>
      </Card>

      <Card className="sales-consultant-list-card overflow-hidden border-slate-200/90 shadow-none">
        <CardContent className="p-0">
          {rows.length === 0 ? (
            <div className="m-4 rounded-md border border-dashed p-10 text-center text-sm text-muted-foreground">
              {filtersOn ? 'No renewals match these filters.' : emptyText[query.view]}
            </div>
          ) : (
            <div className={cn('overflow-x-auto', page.isFetching && 'opacity-70')}>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Due</TableHead>
                    <TableHead>Customer</TableHead>
                    <TableHead>Car</TableHead>
                    <TableHead>Current insurer</TableHead>
                    <TableHead className="text-right">Last premium</TableHead>
                    <TableHead>Owner</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead>Next follow-up</TableHead>
                    <TableHead className="w-20" />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.map((row) => {
                    const decided = row.status === 'RENEWED' || row.status === 'LOST';
                    const canReopen = decided && data.is_lead;
                    const phone = row.customer_phone?.replace(/\s/g, '');
                    return (
                      <TableRow key={row.id} className="hover:bg-slate-50/80">
                        <TableCell className="whitespace-nowrap">
                          <span className="block text-heading">{dateOnly(row.due_date)}</span>
                          {!decided ? (
                            <span
                              className={cn(
                                'block text-[11px]',
                                row.days_left < 0
                                  ? 'text-rose-700'
                                  : row.days_left <= 7
                                    ? 'text-amber-700'
                                    : 'text-muted-foreground',
                              )}
                            >
                              {daysLabel(row.days_left)}
                            </span>
                          ) : null}
                        </TableCell>
                        <TableCell className="max-w-44">
                          <Link
                            href={customerDetailHref(role, row.customer_id)}
                            className="block truncate text-heading hover:text-primary hover:underline"
                            title={row.customer_name}
                          >
                            {row.customer_name}
                          </Link>
                          <span className="block text-[11px] text-muted-foreground">
                            {row.customer_phone ?? '—'}
                          </span>
                        </TableCell>
                        <TableCell className="max-w-44">
                          <span className="block truncate text-xs text-heading">
                            {row.vehicle ?? 'Car'}
                          </span>
                          <span className="block text-[11px] text-muted-foreground">
                            {row.booking_number}
                            {data.branches.length > 1 && row.branch_name
                              ? ` · ${row.branch_name}`
                              : ''}
                          </span>
                        </TableCell>
                        <TableCell className="max-w-44">
                          <span className="block truncate text-xs text-heading">
                            {row.current_insurer ?? '—'}
                          </span>
                          <span className="block text-[11px] text-muted-foreground">
                            {row.policy_number ?? 'No policy no.'}
                          </span>
                        </TableCell>
                        <TableCell className="whitespace-nowrap text-right tabular-nums">
                          {rupees(row.last_premium)}
                        </TableCell>
                        <TableCell className="whitespace-nowrap text-xs">
                          {row.assigned_user_name ?? (
                            <span className="text-amber-700">Not taken</span>
                          )}
                        </TableCell>
                        <TableCell>
                          <Badge
                            variant={statusVariant[row.status]}
                            className="rounded px-2 py-0 text-[11px]"
                          >
                            {renewalStatusLabels[row.status]}
                          </Badge>
                          <StatusDetail row={row} />
                        </TableCell>
                        <TableCell className="max-w-40 text-xs">
                          {row.next_followup_at ? (
                            <>
                              <span className="block whitespace-nowrap text-heading">
                                {dateOnly(row.next_followup_at)}
                              </span>
                              {row.followup_note ? (
                                <span
                                  className="block truncate text-[11px] text-muted-foreground"
                                  title={row.followup_note}
                                >
                                  {row.followup_note}
                                </span>
                              ) : null}
                            </>
                          ) : (
                            '—'
                          )}
                        </TableCell>
                        <TableCell>
                          <div className="flex items-center justify-end gap-1">
                            {phone ? (
                              <Button
                                asChild
                                variant="ghost"
                                size="icon"
                                className="size-7"
                                aria-label={`Call ${row.customer_name}`}
                              >
                                <a href={`tel:${phone}`}>
                                  <PhoneCall className="size-3.5" />
                                </a>
                              </Button>
                            ) : null}
                            <DropdownMenu>
                              <DropdownMenuTrigger asChild>
                                <Button
                                  variant="ghost"
                                  size="icon"
                                  className="size-7"
                                  aria-label={`Actions for ${row.customer_name}`}
                                >
                                  <MoreHorizontal className="size-4" />
                                </Button>
                              </DropdownMenuTrigger>
                              <DropdownMenuContent align="end">
                                <DropdownMenuItem asChild>
                                  <Link
                                    href={`/${role}/insurance-cases?view=ALL&case=${row.case_id}`}
                                  >
                                    Open the case
                                  </Link>
                                </DropdownMenuItem>
                                {!row.can_work && !decided ? (
                                  <DropdownMenuItem disabled className="max-w-64 whitespace-normal">
                                    Only {row.assigned_user_name ?? 'the case owner'} or the
                                    Insurance Manager can update this renewal.
                                  </DropdownMenuItem>
                                ) : null}
                                {row.can_work && !decided ? (
                                  <>
                                    <DropdownMenuSeparator />
                                    <DropdownMenuItem
                                      onClick={() => setDialog({ action: 'CONTACT', row })}
                                    >
                                      Contacted
                                    </DropdownMenuItem>
                                    <DropdownMenuItem
                                      onClick={() => setDialog({ action: 'QUOTE', row })}
                                    >
                                      Quote sent
                                    </DropdownMenuItem>
                                    <DropdownMenuItem
                                      onClick={() => setDialog({ action: 'FOLLOWUP', row })}
                                    >
                                      Follow-up
                                    </DropdownMenuItem>
                                    <DropdownMenuSeparator />
                                    <DropdownMenuItem
                                      onClick={() => setDialog({ action: 'RENEWED', row })}
                                    >
                                      Renewed
                                    </DropdownMenuItem>
                                    <DropdownMenuItem
                                      onClick={() => setDialog({ action: 'LOST', row })}
                                    >
                                      Lost
                                    </DropdownMenuItem>
                                  </>
                                ) : null}
                                {canReopen ? (
                                  <DropdownMenuItem
                                    disabled={reopen.isPending}
                                    onClick={() =>
                                      reopen.mutate({
                                        renewalId: row.id,
                                        version: row.version,
                                        action: 'REOPEN',
                                      })
                                    }
                                  >
                                    Reopen
                                  </DropdownMenuItem>
                                ) : null}
                              </DropdownMenuContent>
                            </DropdownMenu>
                          </div>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </div>
          )}
          <TablePagination
            page={effective.page}
            pageSize={effective.pageSize}
            total={data.total}
            onPageChange={(next) => change({ page: next })}
            onPageSizeChange={(size) => change({ pageSize: size as 25 | 50 | 100 })}
          />
        </CardContent>
      </Card>

      {dialog ? (
        <RenewalDialog
          key={`${dialog.action}-${dialog.row.id}`}
          action={dialog.action}
          row={dialog.row}
          insurerNames={insurerNames}
          onClose={() => setDialog(null)}
        />
      ) : null}
    </PageShell>
  );
}

function StatusDetail({ row }: { row: InsuranceRenewalRow }) {
  const text =
    row.status === 'RENEWED'
      ? [row.renewed_insurer, row.renewed_premium === null ? null : rupees(row.renewed_premium)]
          .filter(Boolean)
          .join(' · ')
      : row.status === 'LOST'
        ? row.lost_reason
        : row.status === 'QUOTED'
          ? [row.quoted_insurer, row.quoted_premium === null ? null : rupees(row.quoted_premium)]
              .filter(Boolean)
              .join(' · ')
          : null;
  if (!text) return null;
  return (
    <span className="mt-1 block max-w-48 truncate text-[11px] text-muted-foreground" title={text}>
      {text}
    </span>
  );
}

const dialogText: Record<
  Dialog['action'],
  { title: string; submit: string; success: string; description: string }
> = {
  CONTACT: {
    title: 'Customer contacted',
    submit: 'Save',
    success: 'Marked as contacted',
    description: 'Record that you spoke to or messaged the customer about renewing.',
  },
  QUOTE: {
    title: 'Renewal quote sent',
    submit: 'Save quote',
    success: 'Renewal quote saved',
    description: 'The insurer and premium you quoted to the customer.',
  },
  RENEWED: {
    title: 'Policy renewed',
    submit: 'Mark renewed',
    success: 'Renewal recorded',
    description: 'The new policy details. The case’s own-damage end date moves to the new one.',
  },
  LOST: {
    title: 'Renewal lost',
    submit: 'Mark lost',
    success: 'Renewal marked lost',
    description: 'Why the customer did not renew with us.',
  },
  FOLLOWUP: {
    title: 'Set a follow-up',
    submit: 'Save follow-up',
    success: 'Follow-up set',
    description: 'When to call the customer again.',
  },
};

function RenewalDialog({
  action,
  row,
  insurerNames,
  onClose,
}: {
  action: Dialog['action'];
  row: InsuranceRenewalRow;
  insurerNames: string[];
  onClose: () => void;
}) {
  const [insurer, setInsurer] = useState(row.quoted_insurer ?? row.current_insurer ?? '');
  const [premium, setPremium] = useState(
    action === 'RENEWED' && row.quoted_premium !== null ? String(row.quoted_premium) : '',
  );
  const [policyNumber, setPolicyNumber] = useState('');
  const [odEnd, setOdEnd] = useState(oneYearAfter(row.due_date));
  const [reason, setReason] = useState<(typeof lostReasons)[number] | ''>('');
  const [note, setNote] = useState(action === 'FOLLOWUP' ? (row.followup_note ?? '') : '');
  const [followupDate, setFollowupDate] = useState(
    row.next_followup_at ? row.next_followup_at.slice(0, 10) : plusDays(todayIso(), 2),
  );
  const text = dialogText[action];
  const save = useInsuranceAction(updateInsuranceRenewal, text.success, onClose);
  const premiumValue = numberOrNull(premium);

  const disabled =
    action === 'QUOTE'
      ? insurer.trim().length < 2 || premiumValue === null || premiumValue <= 0
      : action === 'RENEWED'
        ? insurer.trim().length < 2 ||
          policyNumber.trim().length < 2 ||
          premiumValue === null ||
          premiumValue <= 0
        : action === 'LOST'
          ? !reason || (reason === 'Other' && note.trim().length < 3)
          : action === 'FOLLOWUP'
            ? !followupDate
            : false;

  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={text.title}
      description={
        <>
          {text.description}{' '}
          <span className="text-heading">
            {row.customer_name}
            {row.vehicle ? ` · ${row.vehicle}` : ''}
          </span>
        </>
      }
      size="md"
      submitLabel={text.submit}
      pending={save.isPending}
      submitDisabled={disabled}
      destructive={action === 'LOST'}
      onSubmit={(event) => {
        event.preventDefault();
        if (disabled) return;
        const extra = note.trim();
        const details =
          action === 'CONTACT'
            ? { note: extra || undefined }
            : action === 'QUOTE'
              ? {
                  quoted_insurer: insurer.trim(),
                  quoted_premium: premiumValue ?? 0,
                  note: extra || undefined,
                }
              : action === 'RENEWED'
                ? {
                    renewed_insurer: insurer.trim(),
                    renewed_policy_number: policyNumber.trim(),
                    renewed_premium: premiumValue ?? 0,
                    renewed_od_end: odEnd || undefined,
                  }
                : action === 'LOST'
                  ? {
                      note: reason === 'Other' || !extra ? extra || reason : `${reason} — ${extra}`,
                    }
                  : {
                      followup_at: `${followupDate}T10:00:00+05:30`,
                      note: extra || undefined,
                    };
        save.mutate({ renewalId: row.id, version: row.version, action, details });
      }}
    >
      <FormDialogSection title="Details" columns={action === 'RENEWED' ? 2 : 1}>
        {action === 'QUOTE' || action === 'RENEWED' ? (
          <InsurerField value={insurer} onChange={setInsurer} names={insurerNames} />
        ) : null}
        {action === 'RENEWED' ? (
          <FormDialogField label="New policy number" required>
            <Input
              value={policyNumber}
              maxLength={60}
              onChange={(event) => setPolicyNumber(event.target.value)}
            />
          </FormDialogField>
        ) : null}
        {action === 'QUOTE' || action === 'RENEWED' ? (
          <FormDialogField label="Premium (₹)" required hint="Total including GST">
            <Input
              inputMode="decimal"
              value={premium}
              onChange={(event) => setPremium(event.target.value)}
            />
          </FormDialogField>
        ) : null}
        {action === 'RENEWED' ? (
          <FormDialogField label="New own-damage end" hint="Usually a year after the old one">
            <DatePickerInput
              value={odEnd}
              min={row.due_date}
              onChange={setOdEnd}
              aria-label="New own-damage end"
            />
          </FormDialogField>
        ) : null}
        {action === 'LOST' ? (
          <FormDialogField label="Reason" required>
            <Select
              value={reason}
              onValueChange={(value) => setReason(value as (typeof lostReasons)[number])}
            >
              <SelectTrigger className="w-full" aria-label="Reason">
                <SelectValue placeholder="Pick a reason" />
              </SelectTrigger>
              <SelectContent>
                {lostReasons.map((value) => (
                  <SelectItem key={value} value={value}>
                    {value}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </FormDialogField>
        ) : null}
        {action === 'FOLLOWUP' ? (
          <FormDialogField label="Follow-up date" required>
            <DatePickerInput
              value={followupDate}
              min={todayIso()}
              max={plusDays(todayIso(), 180)}
              clearable={false}
              onChange={setFollowupDate}
              aria-label="Follow-up date"
            />
          </FormDialogField>
        ) : null}
        {action !== 'RENEWED' ? (
          <FormDialogField
            label={action === 'LOST' ? 'More detail' : 'Note'}
            optional={action !== 'LOST' || reason !== 'Other'}
            required={action === 'LOST' && reason === 'Other'}
          >
            <Textarea
              value={note}
              maxLength={400}
              placeholder={
                action === 'CONTACT'
                  ? 'e.g. Wants a quote from the same insurer'
                  : action === 'LOST'
                    ? 'e.g. Went with a cheaper online policy'
                    : undefined
              }
              onChange={(event) => setNote(event.target.value)}
            />
          </FormDialogField>
        ) : null}
      </FormDialogSection>
    </FormDialog>
  );
}

const otherInsurer = '__other__';

function InsurerField({
  value,
  onChange,
  names,
}: {
  value: string;
  onChange: (value: string) => void;
  names: string[];
}) {
  const [typing, setTyping] = useState(false);
  if (names.length === 0 || typing || (value !== '' && !names.includes(value)))
    return (
      <FormDialogField label="Insurer" required>
        <div className="flex gap-2">
          <Input value={value} maxLength={120} onChange={(event) => onChange(event.target.value)} />
          {names.length > 0 ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                setTyping(false);
                onChange('');
              }}
            >
              Pick
            </Button>
          ) : null}
        </div>
      </FormDialogField>
    );
  return (
    <FormDialogField label="Insurer" required>
      <Select
        value={names.includes(value) ? value : ''}
        onValueChange={(next) => {
          if (next === otherInsurer) {
            setTyping(true);
            onChange('');
          } else onChange(next);
        }}
      >
        <SelectTrigger className="w-full" aria-label="Insurer">
          <SelectValue placeholder="Pick the insurer" />
        </SelectTrigger>
        <SelectContent>
          {names.map((name) => (
            <SelectItem key={name} value={name}>
              {name}
            </SelectItem>
          ))}
          <SelectItem value={otherInsurer}>Another insurer…</SelectItem>
        </SelectContent>
      </Select>
    </FormDialogField>
  );
}
