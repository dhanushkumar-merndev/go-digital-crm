'use client';

import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { flexRender, getCoreRowModel, useReactTable, type ColumnDef } from '@tanstack/react-table';
import { CheckCircle2, Clock3, Download, FileWarning, Search, X, XCircle } from 'lucide-react';
import Link from 'next/link';
import { usePathname, useSearchParams } from 'next/navigation';
import { useCallback, useMemo, useState } from 'react';
import { DateRangeField } from '@/components/shared/date-range-dialog';
import { FilterMetricCard, type FilterMetric } from '@/components/shared/filter-metric-card';
import { kpiGridColumns } from '@/components/shared/kpi-grid';
import { PagePictures } from './page-pictures';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { ErrorState } from '@/components/shared/page-states';
import { StatusBadge } from '@/components/shared/status-badge';
import { TablePagination, type TablePageSize } from '@/components/shared/table-pagination';
import { UnderlineTabs } from '@/components/shared/underline-tabs';
import { OnboardingReviewSkeleton } from '@/components/skeletons';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader } from '@/components/ui/card';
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
import { useDebouncedValue } from '@/hooks/use-debounced-value';
import type { PageSpec } from '@/lib/domain';
import { replaceQueryString } from '@/lib/navigation/replace-query-string';
import { usePlatformRealtimeInvalidation } from '@/lib/realtime/use-realtime-invalidation';
import { cn } from '@/lib/utils';
import {
  fetchOnboardingReviews,
  type OnboardingReviewPage,
  type OnboardingReviewRow,
} from './onboarding-review-api';
import {
  downloadOnboardingReviewsCsv,
  formatReviewDate,
  OnboardingPeekSheet,
  waitingFor,
  waitingHours,
} from './onboarding-review-parts';
import {
  onboardingReviewCompletenessLabels,
  onboardingReviewCompletenessOptions,
  onboardingReviewSortLabels,
  onboardingReviewStatuses,
  onboardingReviewStatusLabels,
  parseOnboardingReviewQuery,
  toOnboardingReviewQueryString,
  type OnboardingReviewCompleteness,
  type OnboardingReviewQuery,
  type OnboardingReviewSort,
  type OnboardingReviewStatus,
} from './onboarding-review-query';

export { waitingFor };

const detailHref = (row: OnboardingReviewRow) => `/super-admin/onboarding-reviews/${row.id}`;

function OnboardingStatusSummary({
  kpis,
  status,
  onSelectStatus,
}: {
  kpis: OnboardingReviewPage['kpis'];
  status: OnboardingReviewStatus;
  onSelectStatus: (status: OnboardingReviewStatus) => void;
}) {
  const total = kpis.submitted + kpis.changes_required + kpis.approved + kpis.rejected;
  const shareOf = (count: number) => (total ? Math.round((count / total) * 100) : 0);
  const pick = (target: OnboardingReviewStatus) =>
    onSelectStatus(status === target ? 'all' : target);
  const oldestHours =
    kpis.submitted && kpis.oldest_waiting_at ? waitingHours(kpis.oldest_waiting_at) : 0;

  const cards: Array<{
    key: OnboardingReviewStatus;
    metric: FilterMetric;
  }> = [
    {
      key: 'submitted',
      metric: {
        label: 'Pending review',
        value: kpis.submitted,
        icon: Clock3,
        chip: 'bg-amber-50 text-amber-600',
        rate: shareOf(kpis.submitted),
        helper: kpis.oldest_waiting_at
          ? `oldest waiting ${waitingFor(kpis.oldest_waiting_at)}`
          : 'queue clear',
        good: kpis.submitted === 0,
        neutral: kpis.submitted === 0 || oldestHours < 48,
      },
    },
    {
      key: 'changes-required',
      metric: {
        label: 'Changes requested',
        value: kpis.changes_required,
        icon: FileWarning,
        chip: 'bg-orange-50 text-orange-600',
        rate: shareOf(kpis.changes_required),
        helper: 'with Business Owner',
        good: kpis.changes_required === 0,
        neutral: true,
      },
    },
    {
      key: 'approved',
      metric: {
        label: 'Approved',
        value: kpis.approved,
        icon: CheckCircle2,
        chip: 'bg-emerald-50 text-emerald-600',
        rate: shareOf(kpis.approved),
        helper: 'dealerships activated',
        good: true,
      },
    },
    {
      key: 'rejected',
      metric: {
        label: 'Rejected',
        value: kpis.rejected,
        icon: XCircle,
        chip: 'bg-rose-50 text-rose-600',
        rate: shareOf(kpis.rejected),
        helper: 'data kept, access closed',
        good: kpis.rejected === 0,
        neutral: kpis.rejected === 0,
      },
    },
  ];

  return (
    <div className={cn('grid gap-2.5', kpiGridColumns(cards.length))}>
      {cards.map((entry) => (
        <FilterMetricCard
          key={entry.key}
          card={entry.metric}
          active={status === entry.key}
          onSelect={() => pick(entry.key)}
        />
      ))}
    </div>
  );
}

export function OnboardingReviewWorkspace({ spec }: { spec: PageSpec }) {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  usePlatformRealtimeInvalidation([
    { resource: 'onboarding', queryKeys: [['platform-onboarding-reviews']] },
  ]);
  const [query, setQuery] = useState<OnboardingReviewQuery>(() =>
    parseOnboardingReviewQuery(searchParams),
  );
  const [peek, setPeek] = useState<OnboardingReviewRow | null>(null);
  const debouncedSearch = useDebouncedValue(query.search, 300);
  const requestQuery = useMemo(
    () => ({ ...query, search: debouncedSearch }),
    [debouncedSearch, query],
  );
  const reviews = useQuery({
    queryKey: ['platform-onboarding-reviews', requestQuery],
    queryFn: ({ signal }) => fetchOnboardingReviews(requestQuery, signal),
    placeholderData: keepPreviousData,
  });
  const changeQuery = useCallback(
    (next: Partial<OnboardingReviewQuery>) => {
      const updated = { ...query, ...next };
      setQuery(updated);
      replaceQueryString(pathname, toOnboardingReviewQueryString(updated));
    },
    [pathname, query],
  );

  const selectStatus = useCallback(
    (status: OnboardingReviewStatus) =>
      changeQuery({
        status,
        page: 1,
        sort: status === 'submitted' ? 'submitted:asc' : 'submitted:desc',
      }),
    [changeQuery],
  );

  const columns = useMemo<ColumnDef<OnboardingReviewRow>[]>(
    () => [
      {
        id: 'dealership',
        header: 'Dealership',
        cell: ({ row }) => {
          const item = row.original;
          const subtitle = `${item.legal_name} · ${item.gst_number}`;
          return (
            <div className="max-w-[230px]">
              <Link
                className="block truncate font-semibold text-blue-700 hover:underline"
                title={item.organization_name}
                href={detailHref(item)}
              >
                {item.organization_name}
              </Link>
              <p className="truncate text-[11px] text-muted-foreground" title={subtitle}>
                {item.legal_name} · <span className="font-mono">{item.gst_number}</span>
              </p>
            </div>
          );
        },
      },
      {
        id: 'owner',
        header: 'Business Owner',
        cell: ({ row }) =>
          row.original.owner ? (
            <div className="max-w-[175px]">
              <Link
                className="block truncate font-medium text-heading hover:text-blue-700 hover:underline"
                title={row.original.owner.full_name}
                href={`/super-admin/business-owners/${row.original.owner.id}`}
              >
                {row.original.owner.full_name}
              </Link>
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
        id: 'package',
        header: 'Package',
        cell: ({ row }) => {
          const item = row.original;
          const missing = item.missing_items;
          return (
            <div className="max-w-[180px]">
              <div className="flex items-center gap-1.5 text-xs">
                <span className="font-medium tabular-nums text-heading">v{item.version}</span>
                <span className="text-muted-foreground">·</span>
                <span className="tabular-nums text-muted-foreground">
                  {item.document_count} {item.document_count === 1 ? 'doc' : 'docs'}
                </span>
                {missing.length ? (
                  <Badge
                    variant="warning"
                    className="px-1.5 py-0 text-[10px]"
                    title={missing.join(', ')}
                  >
                    {missing.length} missing
                  </Badge>
                ) : (
                  <Badge variant="success" className="px-1.5 py-0 text-[10px]">
                    Complete
                  </Badge>
                )}
              </div>
              {missing.length ? (
                <p
                  className="mt-0.5 truncate text-[10px] text-amber-700"
                  title={missing.join(', ')}
                >
                  {missing.join(', ')}
                </p>
              ) : null}
            </div>
          );
        },
      },
      {
        id: 'submitted',
        header: 'Submitted',
        cell: ({ row }) => {
          const item = row.original;
          const hours = item.status === 'SUBMITTED' ? waitingHours(item.submitted_at) : 0;
          return (
            <div className="text-[11px] leading-4 tabular-nums">
              <p className="text-heading-soft">{formatReviewDate(item.submitted_at)}</p>
              {item.status === 'SUBMITTED' ? (
                <p
                  className={cn(
                    'mt-0.5 text-[10px] font-medium',
                    hours >= 72
                      ? 'text-rose-600'
                      : hours >= 24
                        ? 'text-amber-700'
                        : 'text-muted-foreground',
                  )}
                >
                  Waiting {waitingFor(item.submitted_at)}
                </p>
              ) : null}
            </div>
          );
        },
      },
      {
        id: 'reviewer',
        header: 'Review',
        cell: ({ row }) => {
          const item = row.original;
          return item.reviewer ? (
            <div className="max-w-[180px] text-[11px] leading-4">
              <p className="truncate font-medium text-heading-soft" title={item.reviewer}>
                {item.reviewer}
              </p>
              <p
                className="mt-0.5 truncate text-[10px] text-muted-foreground"
                title={item.review_note ?? formatReviewDate(item.reviewed_at)}
              >
                {item.review_note ? item.review_note : formatReviewDate(item.reviewed_at)}
              </p>
            </div>
          ) : (
            <span className="text-[11px] text-muted-foreground">Awaiting review</span>
          );
        },
      },
      {
        id: 'status',
        header: 'Status',
        cell: ({ row }) => <StatusBadge value={row.original.status} />,
      },
      {
        id: 'action',
        header: () => <span className="sr-only">Action</span>,
        cell: ({ row }) => (
          <div className="flex items-center justify-end">
            <Button
              asChild
              size="sm"
              className="h-7 px-2.5 text-xs"
              variant={row.original.status === 'SUBMITTED' ? 'default' : 'outline'}
            >
              <Link href={detailHref(row.original)}>
                {row.original.status === 'SUBMITTED' ? 'Review' : 'View'}
              </Link>
            </Button>
          </div>
        ),
      },
    ],
    [],
  );
  // TanStack Table returns an imperative model; React Compiler intentionally skips this hook.
  // eslint-disable-next-line react-hooks/incompatible-library
  const table = useReactTable({
    data: reviews.data?.rows ?? [],
    columns,
    getRowId: (row) => row.id,
    getCoreRowModel: getCoreRowModel(),
    manualPagination: true,
    rowCount: reviews.data?.total ?? 0,
  });

  if (reviews.isPending) return <OnboardingReviewSkeleton />;
  if (reviews.isError || !reviews.data)
    return (
      <PageShell>
        <PageHeader spec={{ ...spec, primaryAction: undefined }} />
        <ErrorState
          title="The onboarding review queue is unavailable"
          description="Try again. If it keeps failing, sign out and in again."
          onRetry={() => void reviews.refetch()}
        />
      </PageShell>
    );

  const kpis = reviews.data.kpis;
  const totalSubmissions = kpis.submitted + kpis.changes_required + kpis.approved + kpis.rejected;
  const tabCounts: Record<OnboardingReviewStatus, number> = {
    submitted: kpis.submitted,
    'changes-required': kpis.changes_required,
    approved: kpis.approved,
    rejected: kpis.rejected,
    all: totalSubmissions,
  };
  const hasFilters = Boolean(
    query.search ||
    query.status !== 'submitted' ||
    query.completeness !== 'all' ||
    query.submittedFrom ||
    query.submittedTo ||
    query.sort !== 'submitted:asc',
  );

  return (
    <PageShell className="pb-8">
      <PageHeader
        spec={{ ...spec, primaryAction: undefined }}
        description="Check each dealership's company details and documents before it goes live. Every decision needs a reason and emails the owner."
      />
      <OnboardingStatusSummary kpis={kpis} status={query.status} onSelectStatus={selectStatus} />
      <PagePictures page="reviews" />

      <div className="space-y-4">
        <UnderlineTabs
          ariaLabel="Onboarding review statuses"
          value={query.status}
          onValueChange={(status) => selectStatus(status as OnboardingReviewStatus)}
          tabs={onboardingReviewStatuses.map((status) => ({
            value: status,
            label: onboardingReviewStatusLabels[status],
            count: tabCounts[status],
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
                    changeQuery({
                      search: '',
                      status: 'submitted',
                      completeness: 'all',
                      submittedFrom: '',
                      submittedTo: '',
                      sort: 'submitted:asc',
                      page: 1,
                    })
                  }
                >
                  <X className="size-3.5" />
                  Clear filters
                </Button>
              ) : null}
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-8 gap-1.5 bg-white text-xs"
                disabled={reviews.data.rows.length === 0}
                onClick={() => downloadOnboardingReviewsCsv(reviews.data.rows)}
              >
                <Download className="size-3.5" />
                Export CSV
              </Button>
            </>
          }
        />

        <Card className="sales-consultant-list-card overflow-hidden border-slate-200/90 shadow-none">
          <CardHeader className="border-b border-slate-100 bg-white p-4">
            <div className="grid grid-cols-2 items-end gap-2.5 sm:grid-cols-3 lg:grid-cols-[1.6fr_1fr_1fr_1.15fr_1fr]">
              <label className="col-span-2 grid min-w-0 gap-1 text-[10px] font-medium text-label sm:col-span-3 lg:col-span-1">
                Search
                <div className="relative">
                  <Search className="absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                  <Input
                    value={query.search}
                    onChange={(event) => changeQuery({ search: event.target.value, page: 1 })}
                    className="h-8 bg-white pl-8 text-[10px]"
                    placeholder="Dealership, legal, GSTIN or owner…"
                    aria-label="Search onboarding submissions"
                  />
                </div>
              </label>
              <label className="grid min-w-0 gap-1 text-[10px] font-medium text-label">
                Status
                <Select
                  value={query.status}
                  onValueChange={(status) => selectStatus(status as OnboardingReviewStatus)}
                >
                  <SelectTrigger className="h-8 bg-white text-xs" aria-label="Status">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {onboardingReviewStatuses.map((status) => (
                      <SelectItem key={status} value={status}>
                        {onboardingReviewStatusLabels[status]}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </label>
              <label className="grid min-w-0 gap-1 text-[10px] font-medium text-label">
                Package
                <Select
                  value={query.completeness}
                  onValueChange={(completeness) =>
                    changeQuery({
                      completeness: completeness as OnboardingReviewCompleteness,
                      page: 1,
                    })
                  }
                >
                  <SelectTrigger className="h-8 bg-white text-xs" aria-label="Package completeness">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {onboardingReviewCompletenessOptions.map((option) => (
                      <SelectItem key={option} value={option}>
                        {onboardingReviewCompletenessLabels[option]}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </label>
              <div className="grid min-w-0 gap-1 text-[10px] font-medium text-label">
                Submitted date
                <DateRangeField
                  value={{ from: query.submittedFrom, to: query.submittedTo }}
                  pastOnly
                  title="Submitted date range"
                  description="Show onboarding submissions sent in this period (IST)."
                  placeholder="All dates"
                  className="h-8 bg-white px-2.5 text-[10px]"
                  onApply={(range) =>
                    changeQuery({ submittedFrom: range.from, submittedTo: range.to, page: 1 })
                  }
                />
              </div>
              <label className="grid min-w-0 gap-1 text-[10px] font-medium text-label">
                Sort by
                <Select
                  value={query.sort}
                  onValueChange={(sort) =>
                    changeQuery({ sort: sort as OnboardingReviewSort, page: 1 })
                  }
                >
                  <SelectTrigger className="h-8 bg-white text-xs" aria-label="Sort">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {Object.entries(onboardingReviewSortLabels).map(([value, label]) => (
                      <SelectItem key={value} value={value}>
                        {label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </label>
            </div>
          </CardHeader>
          <CardContent className="p-0">
            <div className={reviews.isFetching ? 'overflow-x-auto opacity-65' : 'overflow-x-auto'}>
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
                          {flexRender(header.column.columnDef.header, header.getContext())}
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
                          if ((event.target as HTMLElement).closest('a,button,[role="menuitem"]'))
                            return;
                          setPeek(row.original);
                        }}
                      >
                        {row.getVisibleCells().map((cell) => (
                          <TableCell
                            key={cell.id}
                            className={cn(
                              cell.column.id !== 'dealership' &&
                                cell.column.id !== 'owner' &&
                                cell.column.id !== 'package' &&
                                cell.column.id !== 'reviewer' &&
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
                          {query.status === 'submitted' &&
                          !query.search &&
                          query.completeness === 'all' &&
                          !query.submittedFrom &&
                          !query.submittedTo
                            ? 'Nothing is waiting for review'
                            : 'No submissions match this view'}
                        </p>
                        <p className="mt-1 text-xs text-muted-foreground">
                          New dealerships appear here when their owner submits onboarding.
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
              total={reviews.data.total}
              onPageChange={(page) => changeQuery({ page })}
              onPageSizeChange={(pageSize: TablePageSize) =>
                changeQuery({
                  pageSize: pageSize as OnboardingReviewQuery['pageSize'],
                  page: 1,
                })
              }
            />
          </CardContent>
        </Card>
      </div>

      <OnboardingPeekSheet
        record={peek}
        onOpenChange={(open) => {
          if (!open) setPeek(null);
        }}
      />
    </PageShell>
  );
}
