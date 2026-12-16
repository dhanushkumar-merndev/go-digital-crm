'use client';

import { keepPreviousData, useQuery } from '@tanstack/react-query';
import {
  ExternalLink,
  Hourglass,
  MessageSquareHeart,
  Search,
  Star,
  ThumbsDown,
  X,
} from 'lucide-react';
import { usePathname, useSearchParams } from 'next/navigation';
import { useState } from 'react';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { KpiGrid, kpiGridColumns } from '@/components/shared/kpi-grid';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { ErrorState } from '@/components/shared/page-states';
import { TablePagination } from '@/components/shared/table-pagination';
import { UnderlineTabs } from '@/components/shared/underline-tabs';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Progress } from '@/components/ui/progress';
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
import type { Metric, PageSpec } from '@/lib/domain';
import { replaceQueryString } from '@/lib/navigation/replace-query-string';
import { retryRpcRead } from '@/lib/supabase/read-rpc';
import { cn } from '@/lib/utils';
import { ReviewApprovalWorkspace } from '@/features/customer-care/review-approval-workspace';
import {
  feedbackViewLabels,
  feedbackViews,
  fetchCareFeedback,
  type CareFeedbackPage,
  type FeedbackView,
} from './customer-relationship-api';
import { CareCaseSheet } from './care-case-sheet';
import { shortDate } from './customer-relationship-shared';

// Feedback & Reviews (owner plan 2026-12-16): the feedback form Customer Relationship sends after
// delivery, what customers answered, low ratings and the complaint each opened, and who opened the
// Google review page. Google is offered on every rating (no review gating). "Email invitations" is
// the older invite-by-email queue for customers who filled the form.

type View = FeedbackView | 'INVITES';
const tabs: View[] = [...feedbackViews, 'INVITES'];

function metrics(data: CareFeedbackPage): Metric[] {
  const k = data.kpis;
  return [
    {
      label: 'Received this month',
      value: String(k.received_month),
      helper: 'Forms filled',
      icon: MessageSquareHeart,
      tone: 'bg-blue-50 text-blue-700',
    },
    {
      label: 'Awaiting reply',
      value: String(k.awaiting),
      helper: 'Link sent, not filled',
      icon: Hourglass,
      tone: 'bg-amber-50 text-amber-700',
    },
    {
      label: 'Average rating',
      value: k.average_rating == null ? '—' : `${k.average_rating} ★`,
      helper: 'Out of 5',
      icon: Star,
      tone: 'bg-violet-50 text-violet-700',
    },
    {
      label: 'Five stars',
      value: String(k.five_star_month),
      helper: 'This month',
      icon: Star,
      tone: 'bg-emerald-50 text-emerald-700',
    },
    {
      label: 'Low ratings',
      value: String(k.low_month),
      helper: '3 stars or less, this month',
      icon: ThumbsDown,
      tone: k.low_month > 0 ? 'bg-rose-50 text-rose-700' : 'bg-slate-50 text-slate-600',
    },
    {
      label: 'Sent to Google',
      value: String(k.sent_to_google_month),
      helper: 'Opened the review page',
      icon: ExternalLink,
      tone: 'bg-teal-50 text-teal-700',
    },
  ];
}

export function CareFeedbackWorkspace({ spec }: { spec: PageSpec }) {
  const session = useWorkspaceSession();
  const scope = workspaceQueryScope(session);
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const initialView = searchParams.get('view') ?? '';
  const [view, setView] = useState<View>(
    (tabs as string[]).includes(initialView) ? (initialView as View) : 'RECEIVED',
  );
  const [branchId, setBranchId] = useState(searchParams.get('branch') ?? '');
  const [pageNumber, setPageNumber] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [searchText, setSearchText] = useState('');
  const search = useDebouncedValue(searchText, 300);
  const [openCaseId, setOpenCaseId] = useState<string | null>(null);
  const listView: FeedbackView = view === 'INVITES' ? 'RECEIVED' : view;
  const query = { view: listView, branchId, search, page: pageNumber, pageSize };

  const page = useQuery({
    queryKey: ['care-feedback', ...scope, query],
    queryFn: ({ signal }) => fetchCareFeedback(query, signal),
    placeholderData: keepPreviousData,
    retry: retryRpcRead,
  });
  const syncUrl = (nextView: View, nextBranch: string) => {
    const params = new URLSearchParams({ view: nextView });
    if (nextBranch) params.set('branch', nextBranch);
    replaceQueryString(pathname, params.toString());
  };
  const changeView = (next: View) => {
    setView(next);
    setPageNumber(1);
    syncUrl(next, branchId);
  };

  const filtersOn = Boolean(searchText || branchId);
  const header = (
    <PageHeader
      spec={{ ...spec, primaryAction: undefined }}
      actions={
        view !== 'INVITES' && filtersOn ? (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              setSearchText('');
              setBranchId('');
              setPageNumber(1);
              syncUrl(view, '');
            }}
          >
            Clear filters
          </Button>
        ) : undefined
      }
    />
  );
  if (page.isPending)
    return (
      <PageShell>
        {header}
        <Skeleton className="h-10 rounded-lg" />
        <div className={cn('grid gap-2.5', kpiGridColumns(6))}>
          {Array.from({ length: 6 }, (_, index) => (
            <Skeleton key={index} className="h-[118px] rounded-xl" />
          ))}
        </div>
        <Skeleton className="h-96 rounded-xl" />
      </PageShell>
    );
  if (page.isError || !page.data)
    return (
      <PageShell>
        {header}
        <ErrorState
          title="Feedback could not be loaded"
          description="Try again. If it keeps failing, your Customer Relationship permission or branch may have changed."
          reference="GDM-CARE-FEEDBACK"
          onRetry={() => void page.refetch()}
          retrying={page.isFetching}
        />
      </PageShell>
    );
  const data = page.data;
  const avgRatingPct =
    data.kpis.average_rating == null
      ? 0
      : Math.min(Math.round((data.kpis.average_rating / 5) * 100), 100);
  const googleSharePct =
    data.kpis.received_month > 0
      ? Math.min(Math.round((data.kpis.sent_to_google_month / data.kpis.received_month) * 100), 100)
      : 0;

  return (
    <PageShell>
      {header}
      <UnderlineTabs
        ariaLabel="Feedback lists"
        value={view}
        onValueChange={(next) => changeView(next as View)}
        tabs={tabs.map((value) => ({
          value,
          label: value === 'INVITES' ? 'Email invitations' : feedbackViewLabels[value],
          count: value === 'INVITES' ? undefined : (data.view_counts[value] ?? 0),
        }))}
      />
      <KpiGrid metrics={metrics(data)} />
      {view === 'INVITES' ? (
        <ReviewApprovalWorkspace spec={spec} embedded />
      ) : (
        <>
          <Card className="border-slate-200/90 shadow-none">
            <CardContent className="grid gap-4 p-4 sm:grid-cols-2">
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-medium text-heading-soft">Average rating</span>
                  <span className="tabular-nums text-muted-foreground">
                    <span className="font-semibold text-heading">
                      {data.kpis.average_rating == null ? '—' : `${data.kpis.average_rating} / 5`}
                    </span>{' '}
                    ({data.kpis.five_star_month} five-star this month)
                  </span>
                </div>
                <Progress className="h-2 bg-slate-100" value={avgRatingPct} />
              </div>
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-medium text-heading-soft">Opened Google review page</span>
                  <span className="tabular-nums text-muted-foreground">
                    <span className="font-semibold text-heading">{googleSharePct}%</span> (
                    {data.kpis.sent_to_google_month} of {data.kpis.received_month} received)
                  </span>
                </div>
                <Progress className="h-2 bg-slate-100" value={googleSharePct} />
              </div>
            </CardContent>
          </Card>
          <Card className="sales-consultant-list-card border-slate-200/90 shadow-none">
            <CardContent className="p-4">
              <div className="grid grid-cols-1 items-end gap-3 sm:grid-cols-2 xl:grid-cols-[2fr_1fr]">
                <label className="grid min-w-0 gap-1.5 text-xs font-medium text-label">
                  Search
                  <div className="relative">
                    <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                    <Input
                      className="h-9 bg-white pr-8 pl-8 text-xs"
                      placeholder="Customer, phone, booking"
                      value={searchText}
                      onChange={(event) => {
                        setSearchText(event.target.value);
                        setPageNumber(1);
                      }}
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
                      value={branchId || 'all'}
                      onValueChange={(value) => {
                        const nextBranch = value === 'all' ? '' : value;
                        setBranchId(nextBranch);
                        setPageNumber(1);
                        syncUrl(view, nextBranch);
                      }}
                    >
                      <SelectTrigger
                        className="h-9 w-full bg-white text-xs [&>span]:truncate"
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
              </div>
            </CardContent>
          </Card>
          <Card className="sales-consultant-list-card overflow-hidden border-slate-200/90 shadow-none">
            <CardContent className="p-0">
              {data.rows.length === 0 ? (
                <div className="m-4 rounded-md border border-dashed p-10 text-center text-sm text-muted-foreground">
                  {view === 'AWAITING'
                    ? 'No link is waiting for the customer.'
                    : view === 'LOW'
                      ? 'No low rating. Good.'
                      : view === 'REVIEWS'
                        ? 'Nobody has opened the Google review page yet.'
                        : 'No feedback matches these filters.'}
                </div>
              ) : (
                <div className={cn('overflow-x-auto', page.isFetching && 'opacity-70')}>
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Customer</TableHead>
                        <TableHead>Car</TableHead>
                        <TableHead>Sent</TableHead>
                        <TableHead>Rating</TableHead>
                        <TableHead>What they said</TableHead>
                        <TableHead>Google</TableHead>
                        <TableHead>Complaint</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {data.rows.map((row) => (
                        <TableRow
                          key={row.id}
                          className={cn(row.case_id && 'cursor-pointer hover:bg-slate-50/80')}
                          onClick={() => (row.case_id ? setOpenCaseId(row.case_id) : undefined)}
                        >
                          <TableCell className="max-w-44">
                            <span className="block truncate text-heading">
                              {row.customer_name ?? '—'}
                            </span>
                            <span className="block text-[11px] text-muted-foreground">
                              {row.customer_phone ?? '—'}
                              {data.branches.length > 1 && row.branch_name
                                ? ` · ${row.branch_name}`
                                : ''}
                            </span>
                          </TableCell>
                          <TableCell className="max-w-52 text-xs">
                            <span className="block truncate text-heading" title={row.car ?? ''}>
                              {row.car ?? '—'}
                            </span>
                            <span className="block text-[11px] text-muted-foreground">
                              {row.booking_number ?? ''}
                            </span>
                          </TableCell>
                          <TableCell className="whitespace-nowrap text-xs">
                            {row.sent_at ? shortDate(row.sent_at) : '—'}
                            <span className="block text-[11px] text-muted-foreground">
                              {row.submitted_at
                                ? `Filled ${shortDate(row.submitted_at)}`
                                : 'Not filled'}
                            </span>
                          </TableCell>
                          <TableCell>
                            {row.rating ? (
                              <span
                                className={cn(
                                  'text-sm font-medium tabular-nums',
                                  row.rating <= 3 ? 'text-rose-700' : 'text-amber-600',
                                )}
                              >
                                {'★'.repeat(row.rating)}
                                <span className="text-slate-300">{'★'.repeat(5 - row.rating)}</span>
                              </span>
                            ) : (
                              '—'
                            )}
                          </TableCell>
                          <TableCell className="max-w-72 text-xs">
                            <span
                              className="line-clamp-2 text-slate-700"
                              title={row.comments ?? ''}
                            >
                              {row.comments ?? (row.review_keywords ?? []).join(', ') ?? '—'}
                            </span>
                          </TableCell>
                          <TableCell className="whitespace-nowrap text-xs">
                            {row.sent_to_google_at ? (
                              <span className="text-emerald-700">
                                Opened {shortDate(row.sent_to_google_at)}
                              </span>
                            ) : (
                              <span className="text-muted-foreground">—</span>
                            )}
                          </TableCell>
                          <TableCell className="whitespace-nowrap text-xs">
                            {row.case_number ? (
                              <span className="text-primary">
                                {row.case_number}
                                <span className="block text-[11px] text-muted-foreground">
                                  {row.case_stage}
                                </span>
                              </span>
                            ) : (
                              '—'
                            )}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              )}
              <TablePagination
                page={pageNumber}
                pageSize={pageSize}
                total={data.total}
                onPageChange={setPageNumber}
                onPageSizeChange={(size) => {
                  setPageSize(size);
                  setPageNumber(1);
                }}
              />
            </CardContent>
          </Card>
        </>
      )}
      <CareCaseSheet caseId={openCaseId} onClose={() => setOpenCaseId(null)} />
    </PageShell>
  );
}
