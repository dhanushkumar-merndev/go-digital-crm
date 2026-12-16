'use client';

import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Search, X } from 'lucide-react';
import { usePathname, useSearchParams } from 'next/navigation';
import { useState } from 'react';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { TablePagination } from '@/components/shared/table-pagination';
import { UnderlineTabs } from '@/components/shared/underline-tabs';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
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
import { useDebouncedValue } from '@/hooks/use-debounced-value';
import type { PageSpec } from '@/lib/domain';
import { replaceQueryString } from '@/lib/navigation/replace-query-string';
import { retryRpcRead } from '@/lib/supabase/read-rpc';
import { cn } from '@/lib/utils';
import {
  fetchPlateRcPage,
  plateRcViewLabels,
  plateRcViews,
  updateRtoPlateRc,
  type PlateRcAction,
  type PlateRcRow,
  type PlateRcView,
} from './rto-api';
import { dateOnly, formatRegistration, useInvalidateRto, useRtoAction } from './rto-case-shared';
import { RtoCaseSheet } from './rto-case-sheet';
import { StepDialog, plateRcSpecs, type StepSpec } from './rto-case-work';

// Plates & RC: after the number, the desk works in batches — one plate order for many cars, a
// tray of plates fitted in the morning, a bundle of RC cards from the RTO. Select rows, apply one
// step; the server fills in skipped earlier steps and leaves out cases it cannot work.

const viewActions: Record<PlateRcView, { action: PlateRcAction; label: string }[]> = {
  PLATE_ORDER: [{ action: 'PLATE_ORDERED', label: 'Mark ordered' }],
  PLATE_RECEIVE: [{ action: 'PLATE_RECEIVED', label: 'Mark received' }],
  PLATE_FIT: [{ action: 'PLATE_FITTED', label: 'Mark fitted' }],
  FITMENT_UPLOAD: [{ action: 'FITMENT_UPLOADED', label: 'Mark fitment uploaded' }],
  RC_RECEIVE: [
    { action: 'RC_RECEIVED', label: 'Mark RC received' },
    { action: 'RC_DISPATCHED', label: 'Mark posted by RTO' },
  ],
  RC_HAND: [{ action: 'RC_HANDED', label: 'Mark handed over' }],
};

/** A batch step has no per-car files: photos and signed slips go on each case from its sheet. */
function batchSpec(action: PlateRcAction, count: number): StepSpec {
  const spec = plateRcSpecs[action];
  return {
    ...spec,
    title: `${spec.title} · ${count} car${count === 1 ? '' : 's'}`,
    fields: spec.fields.filter((field) => field.kind !== 'file'),
  };
}

function stepCell(row: PlateRcRow, view: PlateRcView) {
  if (view.startsWith('RC'))
    return row.rc_received_at
      ? `RC received ${dateOnly(row.rc_received_at)}`
      : row.rc_dispatched_at
        ? `Posted ${dateOnly(row.rc_dispatched_at)}${row.rc_tracking ? ` · ${row.rc_tracking}` : ''}`
        : 'Not posted yet';
  if (row.plate_fitted_at) return `Fitted ${dateOnly(row.plate_fitted_at)}`;
  if (row.plate_received_at) return `Received ${dateOnly(row.plate_received_at)}`;
  if (row.plate_ordered_at)
    return `Ordered ${dateOnly(row.plate_ordered_at)}${row.plate_vendor ? ` · ${row.plate_vendor}` : ''}${row.plate_order_number ? ` #${row.plate_order_number}` : ''}`;
  return 'Not ordered';
}

export function RtoPlatesRc({ spec }: { spec: PageSpec }) {
  const session = useWorkspaceSession();
  const scope = workspaceQueryScope(session);
  const pathname = usePathname();
  const params = useSearchParams();
  const initialView = (plateRcViews as readonly string[]).includes(params.get('view') ?? '')
    ? (params.get('view') as PlateRcView)
    : 'PLATE_ORDER';
  const [view, setView] = useState<PlateRcView>(initialView);
  const [branchId, setBranchId] = useState(() => params.get('branch') ?? '');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [searchText, setSearchText] = useState(() => params.get('q') ?? '');
  const search = useDebouncedValue(searchText, 300);
  const [selected, setSelected] = useState<string[]>([]);
  const [step, setStep] = useState<PlateRcAction | null>(null);
  const [openCase, setOpenCase] = useState<string | null>(null);
  const invalidate = useInvalidateRto();

  const syncUrl = (nextView: PlateRcView, nextBranch: string, nextSearch: string) => {
    const next = new URLSearchParams();
    next.set('view', nextView);
    if (nextBranch) next.set('branch', nextBranch);
    if (nextSearch) next.set('q', nextSearch);
    replaceQueryString(pathname, next.toString());
  };

  const query = useQuery({
    queryKey: ['rto-plates-rc', ...scope, view, branchId, search, page, pageSize],
    queryFn: ({ signal }) => fetchPlateRcPage({ view, branchId, search, page, pageSize }, signal),
    placeholderData: keepPreviousData,
    retry: retryRpcRead,
  });
  const run = useRtoAction(
    updateRtoPlateRc,
    (_input, result) =>
      `${result.done} updated${result.skipped ? ` · ${result.skipped} left out` : ''}${result.completed ? ` · ${result.completed} completed` : ''}`,
    () => {
      setStep(null);
      setSelected([]);
    },
  );

  const switchView = (next: PlateRcView) => {
    setView(next);
    setPage(1);
    setSelected([]);
    syncUrl(next, branchId, searchText);
  };
  const clearFilters = () => {
    setBranchId('');
    setSearchText('');
    setPage(1);
    setSelected([]);
    syncUrl(view, '', '');
  };
  const header = (
    <PageHeader
      spec={{ ...spec, primaryAction: undefined }}
      actions={
        branchId || searchText ? (
          <Button variant="ghost" size="sm" onClick={clearFilters}>
            Clear filters
          </Button>
        ) : undefined
      }
    />
  );

  if (query.isPending)
    return (
      <PageShell>
        {header}
        <Skeleton className="h-10 rounded-lg" />
        <Skeleton className="h-[420px] rounded-xl" />
      </PageShell>
    );
  if (query.isError || !query.data)
    return (
      <PageShell>
        {header}
        <ErrorState
          title="Plates and RC cards could not be loaded"
          description="Try again. If it keeps failing, your RTO permission or branch may have changed."
          reference="GDM-RTO-PLATES"
          onRetry={() => void query.refetch()}
          retrying={query.isFetching}
        />
      </PageShell>
    );

  const data = query.data;
  const workable = data.rows.filter((row) => row.can_work);
  const allSelected = workable.length > 0 && workable.every((row) => selected.includes(row.id));
  const actions = viewActions[view];

  return (
    <PageShell>
      {header}
      <UnderlineTabs
        ariaLabel="Plate and RC lists"
        value={view}
        onValueChange={(value) => switchView(value as PlateRcView)}
        tabs={plateRcViews.map((value) => ({
          value,
          label: plateRcViewLabels[value],
          count: data.view_counts[value] ?? 0,
        }))}
      />
      <Card className="rounded-xl border-slate-200/90 shadow-none">
        <CardContent className="space-y-3 p-4">
          <div className="flex flex-wrap items-end gap-3">
            <label className="grid min-w-64 flex-1 gap-1.5 text-xs font-medium text-label">
              Search
              <div className="relative">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input
                  className="h-9 bg-white pr-8 pl-8 text-xs"
                  placeholder="Case, booking, customer, phone, registration number"
                  value={searchText}
                  onChange={(event) => {
                    const value = event.target.value;
                    setSearchText(value);
                    setPage(1);
                    syncUrl(view, branchId, value);
                  }}
                />
                {searchText ? (
                  <button
                    type="button"
                    aria-label="Clear search"
                    onClick={() => {
                      setSearchText('');
                      setPage(1);
                      syncUrl(view, branchId, '');
                    }}
                    className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
                  >
                    <X className="size-3.5" />
                  </button>
                ) : null}
              </div>
            </label>
            {data.branches.length > 1 ? (
              <label className="grid w-48 gap-1.5 text-xs font-medium text-label">
                Branch
                <Select
                  value={branchId || 'all'}
                  onValueChange={(value) => {
                    const nextBranch = value === 'all' ? '' : String(value);
                    setBranchId(nextBranch);
                    setPage(1);
                    setSelected([]);
                    syncUrl(view, nextBranch, searchText);
                  }}
                >
                  <SelectTrigger
                    className="h-9 bg-white text-xs [&>span]:truncate"
                    aria-label="Branch"
                  >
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
            <span className="ml-auto text-xs text-muted-foreground">
              {selected.length
                ? `${selected.length} car${selected.length === 1 ? '' : 's'} selected`
                : 'Tick cars below to update them together'}
            </span>
          </div>

          {selected.length > 0 ? (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-blue-200 bg-blue-50/70 px-3 py-2 text-xs text-blue-900">
              <span className="font-medium">
                {selected.length} {selected.length === 1 ? 'car' : 'cars'} selected for batch update
              </span>
              <div className="flex flex-wrap items-center gap-2">
                <Button variant="ghost" size="sm" onClick={() => setSelected([])}>
                  Clear
                </Button>
                {actions.map((item, index) => (
                  <Button
                    key={item.action}
                    size="sm"
                    variant={index === 0 ? 'default' : 'outline'}
                    disabled={run.isPending}
                    onClick={() => setStep(item.action)}
                  >
                    {item.label}
                  </Button>
                ))}
              </div>
            </div>
          ) : null}

          {data.rows.length === 0 ? (
            <EmptyState
              bare
              title={`Nothing in ${plateRcViewLabels[view].toLowerCase()}`}
              description="Cars show here once the registration number is allotted."
            />
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-8">
                      <Checkbox
                        aria-label="Select all"
                        checked={allSelected}
                        disabled={workable.length === 0}
                        onCheckedChange={(checked) =>
                          setSelected(checked ? workable.map((row) => row.id) : [])
                        }
                      />
                    </TableHead>
                    <TableHead>Number</TableHead>
                    <TableHead>Customer</TableHead>
                    <TableHead>Car</TableHead>
                    <TableHead>Where it is</TableHead>
                    <TableHead>Delivery</TableHead>
                    <TableHead className="text-right">Waiting</TableHead>
                    <TableHead>Assigned</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data.rows.map((row) => (
                    <TableRow
                      key={row.id}
                      className={cn(
                        'cursor-pointer hover:bg-slate-50/80',
                        selected.includes(row.id) && 'bg-blue-50/60',
                      )}
                      onClick={() => setOpenCase(row.id)}
                    >
                      <TableCell
                        title={
                          row.can_work ? undefined : 'Take or have this case assigned to update it'
                        }
                        onClick={(event) => event.stopPropagation()}
                      >
                        <Checkbox
                          aria-label={`Select ${row.case_number}`}
                          disabled={!row.can_work}
                          checked={selected.includes(row.id)}
                          onCheckedChange={(checked) =>
                            setSelected((current) =>
                              checked
                                ? [...current, row.id]
                                : current.filter((id) => id !== row.id),
                            )
                          }
                        />
                      </TableCell>
                      <TableCell>
                        <span className="block font-semibold tracking-wide text-heading">
                          {formatRegistration(row.registration_number)}
                        </span>
                        <span className="block text-[11px] text-muted-foreground">
                          {row.case_number} · {row.booking_number}
                        </span>
                      </TableCell>
                      <TableCell>
                        <span className="block text-sm text-heading">{row.customer_name}</span>
                        <span className="block text-[11px] text-muted-foreground">
                          {row.customer_phone ?? ''}
                        </span>
                      </TableCell>
                      <TableCell className="text-xs">
                        {row.vehicle ?? '—'}
                        {row.branch_name ? (
                          <span className="block text-[11px] text-muted-foreground">
                            {row.branch_name}
                          </span>
                        ) : null}
                      </TableCell>
                      <TableCell className="text-xs">{stepCell(row, view)}</TableCell>
                      <TableCell className="whitespace-nowrap text-xs">
                        {row.delivery_status === 'DELIVERED'
                          ? 'Delivered'
                          : dateOnly(row.expected_delivery_date)}
                      </TableCell>
                      <TableCell
                        className={cn(
                          'text-right tabular-nums text-xs',
                          row.days_waiting > 14 && 'font-medium text-rose-700',
                        )}
                      >
                        <span>{row.days_waiting} d</span>
                        {row.days_waiting > 14 ? (
                          <Badge variant="rose" className="ml-1.5 rounded px-1.5 py-0 text-[10px]">
                            Overdue
                          </Badge>
                        ) : null}
                      </TableCell>
                      <TableCell className="text-xs">
                        {row.assigned_user_name ?? 'Not taken'}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
          <TablePagination
            page={page}
            pageSize={pageSize}
            total={data.total}
            onPageChange={setPage}
            onPageSizeChange={(size) => {
              setPageSize(size);
              setPage(1);
            }}
          />
        </CardContent>
      </Card>

      {step ? (
        <StepDialog
          detail={{ organization_id: session?.organizationId ?? '', id: '', branch_id: '' }}
          spec={batchSpec(step, selected.length)}
          pending={run.isPending}
          onClose={() => setStep(null)}
          onSubmit={(values) => run.mutate({ caseIds: selected, action: step, data: values })}
        />
      ) : null}
      <RtoCaseSheet caseId={openCase} onClose={() => setOpenCase(null)} onChanged={invalidate} />
    </PageShell>
  );
}
