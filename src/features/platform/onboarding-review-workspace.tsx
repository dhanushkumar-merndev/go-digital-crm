'use client';

import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { flexRender, getCoreRowModel, useReactTable, type ColumnDef } from '@tanstack/react-table';
import { CheckCircle2, Clock3, FileWarning, Search, XCircle } from 'lucide-react';
import Link from 'next/link';
import { usePathname, useSearchParams } from 'next/navigation';
import { useCallback, useMemo, useState } from 'react';
import { KpiGrid } from '@/components/shared/kpi-grid';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { ErrorState } from '@/components/shared/page-states';
import { StatusBadge } from '@/components/shared/status-badge';
import { TablePagination } from '@/components/shared/table-pagination';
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
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useDebouncedValue } from '@/hooks/use-debounced-value';
import type { Metric, PageSpec } from '@/lib/domain';
import { replaceQueryString } from '@/lib/navigation/replace-query-string';
import { usePlatformRealtimeInvalidation } from '@/lib/realtime/use-realtime-invalidation';
import {
  fetchOnboardingReviews,
  type OnboardingReviewPage,
  type OnboardingReviewRow,
} from './onboarding-review-api';
import {
  onboardingReviewSortLabels,
  onboardingReviewStatuses,
  onboardingReviewStatusLabels,
  parseOnboardingReviewQuery,
  toOnboardingReviewQueryString,
  type OnboardingReviewQuery,
  type OnboardingReviewSort,
  type OnboardingReviewStatus,
} from './onboarding-review-query';

const dateTime = new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeStyle: 'short' });
const formatDate = (value: string | null) => (value ? dateTime.format(new Date(value)) : '—');

/** "3 h", "2 d": how long a submission has waited. */
export function waitingFor(since: string, now = Date.now()) {
  const hours = Math.max(0, Math.floor((now - new Date(since).getTime()) / 3_600_000));
  return hours < 48 ? `${hours} h` : `${Math.floor(hours / 24)} d`;
}

function toMetrics(kpis: OnboardingReviewPage['kpis']): Metric[] {
  return [
    {
      label: 'Pending review',
      value: kpis.submitted.toLocaleString('en-IN'),
      helper: kpis.oldest_waiting_at
        ? `Oldest waiting ${waitingFor(kpis.oldest_waiting_at)}`
        : 'Nothing waiting',
      icon: Clock3,
      tone: kpis.submitted ? 'warning' : 'default',
      href: '/super-admin/onboarding-reviews',
    },
    {
      label: 'Changes requested',
      value: kpis.changes_required.toLocaleString('en-IN'),
      helper: 'With the Business Owner',
      icon: FileWarning,
      href: '/super-admin/onboarding-reviews?status=changes-required',
    },
    {
      label: 'Approved',
      value: kpis.approved.toLocaleString('en-IN'),
      helper: 'Dealership activated',
      icon: CheckCircle2,
      tone: 'success',
      href: '/super-admin/onboarding-reviews?status=approved',
    },
    {
      label: 'Rejected',
      value: kpis.rejected.toLocaleString('en-IN'),
      helper: 'Data kept, access closed',
      icon: XCircle,
      href: '/super-admin/onboarding-reviews?status=rejected',
    },
  ];
}

const detailHref = (row: OnboardingReviewRow) => `/super-admin/onboarding-reviews/${row.id}`;

export function OnboardingReviewWorkspace({ spec }: { spec: PageSpec }) {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  usePlatformRealtimeInvalidation([
    { resource: 'onboarding', queryKeys: [['platform-onboarding-reviews']] },
  ]);
  const [query, setQuery] = useState<OnboardingReviewQuery>(() =>
    parseOnboardingReviewQuery(searchParams),
  );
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
    (next: Partial<OnboardingReviewQuery>) =>
      setQuery((current) => {
        const updated = { ...current, ...next };
        replaceQueryString(pathname, toOnboardingReviewQueryString(updated));
        return updated;
      }),
    [pathname],
  );

  const columns = useMemo<ColumnDef<OnboardingReviewRow>[]>(
    () => [
      {
        id: 'dealership',
        header: 'Dealership',
        cell: ({ row }) => (
          <div className="min-w-48">
            <Link
              className="font-medium text-blue-700 hover:underline"
              href={detailHref(row.original)}
            >
              {row.original.organization_name}
            </Link>
            <p className="text-xs text-muted-foreground">
              {row.original.legal_name} ·{' '}
              <span className="font-mono">{row.original.gst_number}</span>
            </p>
          </div>
        ),
      },
      {
        id: 'owner',
        header: 'Business Owner',
        cell: ({ row }) =>
          row.original.owner ? (
            <div>
              <Link
                className="hover:underline"
                href={`/super-admin/business-owners/${row.original.owner.id}`}
              >
                {row.original.owner.full_name}
              </Link>
              <p className="text-xs text-muted-foreground">{row.original.owner.email}</p>
            </div>
          ) : (
            '—'
          ),
      },
      {
        id: 'version',
        header: 'Version',
        cell: ({ row }) => `v${row.original.version}`,
      },
      {
        id: 'documents',
        header: 'Documents',
        cell: ({ row }) => row.original.document_count,
      },
      {
        id: 'missing',
        header: 'Missing items',
        cell: ({ row }) =>
          row.original.missing_items.length ? (
            <Badge variant="warning" title={row.original.missing_items.join(', ')}>
              {row.original.missing_items.length} missing
            </Badge>
          ) : (
            <Badge variant="success">Complete</Badge>
          ),
      },
      {
        id: 'submitted',
        header: 'Submitted',
        cell: ({ row }) => (
          <div className="text-xs">
            <p>{formatDate(row.original.submitted_at)}</p>
            {row.original.status === 'SUBMITTED' ? (
              <p className="text-muted-foreground">
                Waiting {waitingFor(row.original.submitted_at)}
              </p>
            ) : null}
          </div>
        ),
      },
      {
        id: 'reviewer',
        header: 'Reviewer',
        cell: ({ row }) =>
          row.original.reviewer ? (
            <div className="text-xs">
              <p>{row.original.reviewer}</p>
              <p className="text-muted-foreground">{formatDate(row.original.reviewed_at)}</p>
            </div>
          ) : (
            <span className="text-xs text-muted-foreground">Not reviewed</span>
          ),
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
          <Button
            asChild
            size="sm"
            variant={row.original.status === 'SUBMITTED' ? 'default' : 'outline'}
          >
            <Link href={detailHref(row.original)}>
              {row.original.status === 'SUBMITTED' ? 'Review' : 'View'}
            </Link>
          </Button>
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
          description="A Super Admin session with a verified authenticator code is required."
          onRetry={() => void reviews.refetch()}
        />
      </PageShell>
    );

  return (
    <PageShell>
      <PageHeader
        spec={{ ...spec, primaryAction: undefined }}
        description="Check each dealership's company details and documents before it goes live. Every decision needs a reason and emails the owner."
      />
      <KpiGrid metrics={toMetrics(reviews.data.kpis)} />
      <Tabs
        value={query.status}
        onValueChange={(status) =>
          changeQuery({
            status: status as OnboardingReviewStatus,
            page: 1,
            sort: status === 'submitted' ? 'submitted:asc' : 'submitted:desc',
          })
        }
      >
        <TabsList className="h-auto flex-wrap">
          {onboardingReviewStatuses.map((status) => (
            <TabsTrigger key={status} value={status}>
              {onboardingReviewStatusLabels[status]}
              {status === 'submitted' && reviews.data.kpis.submitted ? (
                <Badge variant="warning" className="ml-1.5 px-1.5">
                  {reviews.data.kpis.submitted}
                </Badge>
              ) : null}
            </TabsTrigger>
          ))}
        </TabsList>
      </Tabs>
      <Card className="overflow-hidden shadow-none">
        <CardHeader className="border-b p-4">
          <div className="flex flex-col gap-3 lg:flex-row lg:items-center">
            <div className="relative min-w-0 flex-1 lg:max-w-sm">
              <Search className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={query.search}
                onChange={(event) => changeQuery({ search: event.target.value, page: 1 })}
                className="pl-9"
                placeholder="Search dealership, legal name or GSTIN…"
                aria-label="Search onboarding submissions"
              />
            </div>
            <div className="flex flex-wrap gap-2">
              <Select
                value={query.sort}
                onValueChange={(sort) =>
                  changeQuery({ sort: sort as OnboardingReviewSort, page: 1 })
                }
              >
                <SelectTrigger className="w-[170px]" aria-label="Sort">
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
              <Select
                value={String(query.pageSize)}
                onValueChange={(value) =>
                  changeQuery({
                    pageSize: Number(value) as OnboardingReviewQuery['pageSize'],
                    page: 1,
                  })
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
          <div className={reviews.isFetching ? 'overflow-x-auto opacity-65' : 'overflow-x-auto'}>
            <Table>
              <TableHeader>
                {table.getHeaderGroups().map((group) => (
                  <TableRow key={group.id}>
                    {group.headers.map((header) => (
                      <TableHead key={header.id} className="whitespace-nowrap">
                        {flexRender(header.column.columnDef.header, header.getContext())}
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
                      <p className="font-medium">
                        {query.status === 'submitted' && !query.search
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
          />
        </CardContent>
      </Card>
    </PageShell>
  );
}
