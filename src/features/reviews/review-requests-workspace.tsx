'use client';

import { TablePagination, type TablePageSize } from '@/components/shared/table-pagination';
import { useDebouncedValue } from '@/hooks/use-debounced-value';
import type { PageSpec } from '@/lib/domain';
import { PageHeader } from '@/components/shared/page-header';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import {
  CircleCheck,
  Clock3,
  ExternalLink,
  Link2,
  MessageSquare,
  MessageSquareHeart,
  Search,
  Send,
  Star,
  TriangleAlert,
} from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { EChart } from '@/components/charts/e-chart';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { KpiGrid } from '@/components/shared/kpi-grid';
import { PerformanceDateRangeSelector } from '@/components/shared/performance-date-range-selector';
import { WhatsAppIcon } from '@/components/shared/whatsapp-icon';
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
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import type { Metric } from '@/lib/domain';
import { performanceRangeForLastDays } from '@/lib/performance-date-range';
import { formatNationalPhone } from '@/lib/phone';
import {
  fetchMyReviewRequests,
  getReviewRequestErrorMessage,
  reviewRequestKeys,
  type ReviewRequestRecord,
  type ReviewRequestView,
} from './review-request-api';
import { SendReviewRequestDialog, type ReviewTarget } from './send-review-request-dialog';

const stateBadge: Record<
  ReviewRequestRecord['state'],
  { label: string; variant: 'success' | 'warning' | 'secondary' }
> = {
  FILLED: { label: 'Filled', variant: 'success' },
  AWAITING: { label: 'Awaiting', variant: 'warning' },
  EXPIRED: { label: 'Expired', variant: 'secondary' },
};
const channelLabel: Record<string, string> = { WHATSAPP: 'WhatsApp', SMS: 'SMS', LINK: 'Link' };

const dayLabel = new Intl.DateTimeFormat('en-IN', {
  day: 'numeric',
  month: 'short',
  timeZone: 'UTC',
});

function ChannelLabel({ channel }: { channel: string }) {
  const label = channelLabel[channel] ?? channel;
  if (channel === 'WHATSAPP') {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-heading-soft">
        <WhatsAppIcon className="size-3.5 shrink-0 text-emerald-600" />
        {label}
      </span>
    );
  }
  if (channel === 'SMS') {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-heading-soft">
        <MessageSquare className="size-3.5 shrink-0 text-blue-600" />
        {label}
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5 text-xs font-medium text-heading-soft">
      <Link2 className="size-3.5 shrink-0 text-slate-500" />
      {label}
    </span>
  );
}

function Stars({ rating }: { rating: number }) {
  return (
    <span className="inline-flex items-center gap-0.5" aria-label={`${rating} out of 5`}>
      {[1, 2, 3, 4, 5].map((value) => (
        <Star
          key={value}
          className={
            value <= rating ? 'size-3.5 fill-amber-400 text-amber-400' : 'size-3.5 text-slate-200'
          }
        />
      ))}
    </span>
  );
}

function formatDate(value: string | null) {
  if (!value) return '—';
  return new Intl.DateTimeFormat('en-IN', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'Asia/Kolkata',
  }).format(new Date(value));
}

function Detail({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="space-y-0.5">
      <dt className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
        {label}
      </dt>
      <dd className="text-sm font-medium text-heading">{children}</dd>
    </div>
  );
}

/** Everything about one request, including the full review the table clips. */
function ReviewRequestDetailDialog({
  record,
  onOpenChange,
  onResend,
}: {
  record: ReviewRequestRecord | null;
  onOpenChange: (open: boolean) => void;
  onResend: (record: ReviewRequestRecord) => void;
}) {
  const badge = record ? stateBadge[record.state] : null;
  return (
    <Dialog open={Boolean(record)} onOpenChange={onOpenChange}>
      {record && badge ? (
        <DialogContent size="md">
          <DialogHeader>
            <DialogTitle className="flex flex-wrap items-center gap-2 text-heading">
              {record.customer_name}
              <Badge variant={badge.variant}>{badge.label}</Badge>
            </DialogTitle>
            <DialogDescription>
              {[record.phone && formatNationalPhone(record.phone), record.interested_model]
                .filter(Boolean)
                .join(' · ') || 'Review request'}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            {record.rating ? (
              <div className="flex items-center justify-between rounded-xl border border-amber-200/70 bg-amber-50/40 px-3.5 py-2.5">
                <div className="flex items-center gap-2">
                  <Stars rating={record.rating} />
                  <span className="text-sm font-semibold text-heading">
                    {record.rating} out of 5
                  </span>
                </div>
                <span className="text-xs font-medium text-amber-800">Customer rating</span>
              </div>
            ) : null}
            {record.keywords.length ? (
              <div className="space-y-1.5">
                <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                  What stood out
                </p>
                <div className="flex flex-wrap gap-1.5">
                  {record.keywords.map((keyword) => (
                    <Badge key={keyword} variant="secondary">
                      {keyword}
                    </Badge>
                  ))}
                </div>
              </div>
            ) : null}
            <div className="space-y-1.5">
              <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                Review
              </p>
              <p className="max-h-60 overflow-y-auto rounded-xl border bg-slate-50/60 p-3.5 text-sm leading-relaxed whitespace-pre-wrap text-heading-soft [overflow-wrap:anywhere]">
                {record.comments ||
                  (record.state === 'FILLED' ? 'No written review.' : 'Not filled yet.')}
              </p>
            </div>
            <dl className="grid grid-cols-2 gap-3 rounded-xl border bg-slate-50/40 p-3.5">
              <Detail label="Sent">{formatDate(record.sent_at)}</Detail>
              <Detail label="Sent via">
                <ChannelLabel channel={record.channel} />
              </Detail>
              <Detail label={record.state === 'FILLED' ? 'Filled' : 'Link expires'}>
                {formatDate(record.state === 'FILLED' ? record.completed_at : record.expires_at)}
              </Detail>
              <Detail label="Google">
                {record.sent_to_google ? (
                  <Badge variant="violet">Opened</Badge>
                ) : (
                  <span className="text-muted-foreground">Not opened</span>
                )}
              </Detail>
            </dl>
            {record.sent_to_google ? (
              <p className="text-xs text-muted-foreground">
                The customer opened your Google review page. The CRM cannot see whether they posted
                there.
              </p>
            ) : null}
          </div>
          {record.state !== 'FILLED' && record.lead_id ? (
            <DialogFooter className="border-t pt-4">
              <Button variant="outline" onClick={() => onOpenChange(false)}>
                Close
              </Button>
              <Button onClick={() => onResend(record)}>
                <Send className="size-3.5" /> Resend request
              </Button>
            </DialogFooter>
          ) : null}
        </DialogContent>
      ) : null}
    </Dialog>
  );
}

const percent = (part: number, whole: number) => (whole ? Math.round((part / whole) * 100) : 0);

function StarRatingsCard({
  ratings,
  averageRating,
  filledCount,
}: {
  ratings: Array<{ rating: number; count: number }>;
  averageRating: number | null;
  filledCount: number;
}) {
  const byStar = new Map(ratings.map((row) => [row.rating, row.count]));
  const rows = [5, 4, 3, 2, 1].map((star) => ({
    star,
    count: byStar.get(star) ?? 0,
  }));
  const total = rows.reduce((sum, row) => sum + row.count, 0);

  return (
    <Card className="flex flex-col overflow-hidden shadow-none">
      <CardHeader className="border-b px-5 py-3.5">
        <CardTitle className="text-sm font-semibold text-heading">Star ratings</CardTitle>
        <CardDescription className="text-xs">Customer rating distribution</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-1 flex-col justify-between gap-4 p-5">
        <div className="flex items-center justify-between gap-3 rounded-xl border bg-slate-50/60 px-4 py-3">
          <div className="flex items-baseline gap-2">
            <span className="text-2xl font-bold tracking-tight tabular-nums text-heading">
              {averageRating !== null ? averageRating.toFixed(1) : '—'}
            </span>
            <span className="text-xs font-medium text-muted-foreground">/ 5</span>
          </div>
          <div className="text-right">
            <Stars rating={averageRating ? Math.round(averageRating) : 0} />
            <p className="mt-1 text-[11px] tabular-nums text-muted-foreground">
              {total > 0
                ? `${total} ${total === 1 ? 'rating' : 'ratings'} · ${filledCount} filled`
                : 'No ratings in this period'}
            </p>
          </div>
        </div>
        <div className="space-y-2.5">
          {rows.map((row) => {
            const share = total ? Math.round((row.count / total) * 100) : 0;
            return (
              <div key={row.star} className="flex items-center gap-3 text-xs">
                <span className="inline-flex w-8 shrink-0 items-center gap-1 font-semibold tabular-nums text-heading-soft">
                  {row.star}
                  <Star className="size-3 fill-amber-400 text-amber-400" />
                </span>
                <div className="h-2 min-w-0 flex-1 overflow-hidden rounded-full bg-slate-100">
                  <div
                    className="h-full rounded-full bg-amber-400 transition-[width] duration-300"
                    style={{ width: `${share}%` }}
                  />
                </div>
                <span className="w-12 shrink-0 text-right tabular-nums text-muted-foreground">
                  <span className="font-semibold text-heading">{row.count}</span>
                  <span className="ml-1 text-[11px]">({share}%)</span>
                </span>
              </div>
            );
          })}
        </div>
      </CardContent>
    </Card>
  );
}

/**
 * Reviews for a Telecaller or Sales Consultant: who they asked, who answered,
 * the stars, and how many were taken on to Google. Own requests only; a
 * request belongs to whoever sent it.
 */
export function ReviewRequestsWorkspace({ spec }: { spec: PageSpec }) {
  const session = useWorkspaceSession();
  const scope = workspaceQueryScope(session);
  const [range, setRange] = useState(() => performanceRangeForLastDays(30));
  const [view, setView] = useState<ReviewRequestView>('ALL');
  const [term, setTerm] = useState('');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<TablePageSize>(25);
  const [sending, setSending] = useState<{ target: ReviewTarget | null } | null>(null);
  const [viewing, setViewing] = useState<ReviewRequestRecord | null>(null);
  const resend = (record: ReviewRequestRecord) => {
    if (!record.lead_id) return;
    setViewing(null);
    setSending({
      target: {
        leadId: record.lead_id,
        customerName: record.customer_name,
        phone: record.phone,
      },
    });
  };
  const debouncedTerm = useDebouncedValue(term.trim());
  if (debouncedTerm !== search) {
    setSearch(debouncedTerm);
    setPage(1);
  }
  const query = useQuery({
    queryKey: reviewRequestKeys.workspace(scope, range, view, search, page, pageSize),
    queryFn: ({ signal }) => fetchMyReviewRequests({ range, view, search, page, pageSize }, signal),
    placeholderData: keepPreviousData,
    staleTime: 60_000,
  });

  const header = (
    <PageHeader
      spec={{ ...spec, primaryAction: undefined }}
      description="Ask customers for a review and see who answered, the stars they gave and who went on to Google."
      actions={
        <div className="flex flex-wrap items-center justify-end gap-2">
          <PerformanceDateRangeSelector
            value={range}
            className="bg-white"
            onChange={(next) => {
              setRange(next);
              setPage(1);
            }}
          />
          <Button className="h-9" onClick={() => setSending({ target: null })}>
            <Send className="size-4" /> Ask for a review
          </Button>
        </div>
      }
    />
  );
  const dialog = (
    <>
      {sending ? (
        <SendReviewRequestDialog
          key={sending.target?.leadId ?? 'pick'}
          open
          onOpenChange={(open) => !open && setSending(null)}
          target={sending.target}
        />
      ) : null}
      <ReviewRequestDetailDialog
        record={viewing}
        onOpenChange={(open) => !open && setViewing(null)}
        onResend={resend}
      />
    </>
  );

  if (query.isPending)
    return (
      <div className="mx-auto w-full space-y-5 pb-16">
        {header}
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-6">
          {Array.from({ length: 6 }, (_, index) => (
            <Skeleton key={index} className="h-[104px] rounded-xl" />
          ))}
        </div>
        <div className="grid gap-4 xl:grid-cols-3">
          <Skeleton className="h-80 rounded-xl min-w-0 xl:col-span-2" />
          <Skeleton className="h-80 rounded-xl" />
        </div>
        <Skeleton className="h-96 rounded-xl" />
        {dialog}
      </div>
    );
  if (query.isError)
    return (
      <div className="mx-auto w-full space-y-5 pb-16">
        {header}
        <Card className="shadow-none">
          <CardContent className="p-10 text-center">
            <TriangleAlert className="mx-auto text-destructive" />
            <p className="mt-3 font-semibold">Reviews could not be loaded</p>
            <p className="text-sm text-muted-foreground">
              {getReviewRequestErrorMessage(query.error)}
            </p>
            <Button className="mt-4" variant="outline" onClick={() => void query.refetch()}>
              Try again
            </Button>
          </CardContent>
        </Card>
        {dialog}
      </div>
    );

  const { kpis, ratings, daily, records, total } = query.data;
  const metrics: Metric[] = [
    {
      label: 'Requests sent',
      value: String(kpis.sent),
      icon: Send,
      tone: 'bg-blue-50 text-blue-600',
      helper: 'Links you sent in this period',
    },
    {
      label: 'Customers filled',
      value: String(kpis.filled),
      icon: CircleCheck,
      tone: 'bg-emerald-50 text-emerald-600',
      helper: `${percent(kpis.filled, kpis.sent)}% response rate`,
    },
    {
      label: 'Awaiting',
      value: String(kpis.awaiting),
      icon: Clock3,
      tone: 'bg-amber-50 text-amber-600',
      helper: `${kpis.expired} expired unanswered`,
    },
    {
      label: 'Average rating',
      value: kpis.average_rating === null ? '—' : `${kpis.average_rating.toFixed(1)} / 5`,
      icon: Star,
      tone: 'bg-yellow-50 text-yellow-600',
      helper: `${kpis.five_star} five-star`,
    },
    {
      label: 'Sent to Google',
      value: String(kpis.sent_to_google),
      icon: ExternalLink,
      tone: 'bg-violet-50 text-violet-600',
      helper: 'Opened your Google review page',
    },
    {
      label: 'Needs attention',
      value: String(kpis.low_rating),
      icon: MessageSquareHeart,
      tone: 'bg-rose-50 text-rose-600',
      helper: '3 stars or fewer',
    },
  ];

  return (
    <div className="mx-auto w-full space-y-5 pb-16">
      {header}
      <KpiGrid metrics={metrics} />
      <div className="grid gap-4 xl:grid-cols-3">
        <Card className="overflow-hidden shadow-none min-w-0 xl:col-span-2">
          <CardHeader className="border-b px-5 py-3.5">
            <CardTitle className="text-sm font-semibold text-heading">
              Requests sent vs filled
            </CardTitle>
            <CardDescription className="text-xs">
              Daily trend of review requests sent and customer responses
            </CardDescription>
          </CardHeader>
          <CardContent className="p-4 pt-3">
            <EChart
              kind="line"
              className="h-64"
              seriesNames={['Sent', 'Filled']}
              data={daily.map((row) => ({
                name: dayLabel.format(new Date(`${row.day}T12:00:00Z`)),
                value: row.sent,
                secondary: row.filled,
              }))}
            />
          </CardContent>
        </Card>
        <StarRatingsCard
          ratings={ratings}
          averageRating={kpis.average_rating}
          filledCount={kpis.filled}
        />
      </div>

      <Card className="overflow-hidden shadow-none">
        <CardHeader className="flex flex-col gap-3 border-b bg-white px-5 py-3.5 sm:flex-row sm:items-center sm:justify-between">
          <Tabs
            value={view}
            onValueChange={(value) => {
              setView(value as ReviewRequestView);
              setPage(1);
            }}
          >
            <TabsList className="h-9 bg-slate-100/90 p-1">
              {(
                [
                  { value: 'ALL', label: 'All', count: kpis.sent },
                  { value: 'AWAITING', label: 'Awaiting', count: kpis.awaiting },
                  { value: 'FILLED', label: 'Filled', count: kpis.filled },
                  { value: 'EXPIRED', label: 'Expired', count: kpis.expired },
                ] as const
              ).map((tab) => (
                <TabsTrigger
                  key={tab.value}
                  value={tab.value}
                  className="h-7 gap-1.5 px-3 text-xs data-[state=active]:bg-white data-[state=active]:text-heading data-[state=active]:shadow-xs"
                >
                  <span>{tab.label}</span>
                  <span className="rounded bg-slate-200/70 px-1.5 py-0.2 text-[10px] font-semibold tabular-nums text-heading-soft">
                    {tab.count}
                  </span>
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
          <div className="relative w-full sm:w-72">
            <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={term}
              onChange={(event) => setTerm(event.target.value)}
              placeholder="Search customer or phone"
              className="h-9 bg-white pl-9 text-xs"
              aria-label="Search review requests"
            />
          </div>
        </CardHeader>
        <CardContent className="overflow-x-auto p-0">
          <Table>
            <TableHeader className="bg-slate-50/90 [&_th]:h-10 [&_th]:text-[10px] [&_th]:font-semibold [&_th]:tracking-wider [&_th]:text-heading-soft">
              <TableRow className="hover:bg-transparent">
                <TableHead>Customer</TableHead>
                <TableHead>Model</TableHead>
                <TableHead>Sent</TableHead>
                <TableHead>Via</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Rating</TableHead>
                <TableHead>Review</TableHead>
                <TableHead>Google</TableHead>
                <TableHead className="text-right">Action</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {records.length ? (
                records.map((record) => {
                  const badge = stateBadge[record.state];
                  return (
                    <TableRow
                      key={record.feedback_id}
                      className="cursor-pointer transition-colors hover:bg-slate-50/70"
                      onClick={() => setViewing(record)}
                    >
                      <TableCell>
                        <p className="font-semibold text-heading">{record.customer_name}</p>
                        {record.phone ? (
                          <p className="text-xs tabular-nums text-muted-foreground">
                            {formatNationalPhone(record.phone)}
                          </p>
                        ) : null}
                      </TableCell>
                      <TableCell className="text-xs font-medium text-heading-soft">
                        {record.interested_model ?? (
                          <span className="font-normal text-muted-foreground">—</span>
                        )}
                      </TableCell>
                      <TableCell className="whitespace-nowrap text-xs tabular-nums text-heading-soft">
                        {formatDate(record.sent_at)}
                      </TableCell>
                      <TableCell>
                        <ChannelLabel channel={record.channel} />
                      </TableCell>
                      <TableCell>
                        <Badge variant={badge.variant}>{badge.label}</Badge>
                      </TableCell>
                      <TableCell>
                        {record.rating ? (
                          <div className="flex items-center gap-1.5">
                            <Stars rating={record.rating} />
                            <span className="text-xs font-semibold tabular-nums text-heading-soft">
                              {record.rating}
                            </span>
                          </div>
                        ) : (
                          <span className="text-muted-foreground">—</span>
                        )}
                      </TableCell>
                      <TableCell className="max-w-72">
                        {record.comments ? (
                          <p className="line-clamp-2 text-xs leading-relaxed text-heading-soft">
                            {record.comments}
                          </p>
                        ) : record.keywords.length ? (
                          <p className="truncate text-xs text-muted-foreground">
                            {record.keywords.join(', ')}
                          </p>
                        ) : (
                          <span className="text-muted-foreground">—</span>
                        )}
                      </TableCell>
                      <TableCell>
                        {record.sent_to_google ? (
                          <Badge variant="violet">Opened</Badge>
                        ) : (
                          <span className="text-muted-foreground">—</span>
                        )}
                      </TableCell>
                      <TableCell className="text-right">
                        {record.state !== 'FILLED' && record.lead_id ? (
                          <Button
                            size="sm"
                            variant="outline"
                            className="h-7 gap-1.5 bg-white text-xs"
                            onClick={(event) => {
                              event.stopPropagation();
                              resend(record);
                            }}
                          >
                            <Send className="size-3" /> Resend
                          </Button>
                        ) : (
                          <Button
                            size="sm"
                            variant="ghost"
                            className="h-7 text-xs font-semibold text-blue-600 hover:bg-blue-50 hover:text-blue-700"
                            onClick={(event) => {
                              event.stopPropagation();
                              setViewing(record);
                            }}
                          >
                            View
                          </Button>
                        )}
                      </TableCell>
                    </TableRow>
                  );
                })
              ) : (
                <TableRow>
                  <TableCell colSpan={9} className="h-32 text-center text-sm text-muted-foreground">
                    {kpis.sent
                      ? 'No requests in this view.'
                      : 'No review requests yet. Use “Ask for a review” to send your first one.'}
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </CardContent>
        <TablePagination
          page={page}
          pageSize={pageSize}
          total={total}
          onPageChange={setPage}
          onPageSizeChange={(next) => {
            setPageSize(next);
            setPage(1);
          }}
        />
      </Card>
      <p className="text-center text-xs text-muted-foreground">
        Customers are taken to Google whatever they rate: asking only happy customers is review
        gating, which Google does not allow. 3-star-or-lower feedback also opens a customer-care
        case.
      </p>
      {dialog}
    </div>
  );
}
