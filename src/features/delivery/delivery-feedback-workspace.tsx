'use client';

import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Clock3,
  Link as LinkIcon,
  MessageSquareMore,
  MessageSquarePlus,
  PackageCheck,
  Search,
  Star,
  X,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import {
  workspaceQueryScope,
  useWorkspaceSession,
} from '@/components/providers/workspace-session-provider';
import { FormDialog, FormDialogField, FormDialogSection } from '@/components/shared/form-dialog';
import { KpiGrid } from '@/components/shared/kpi-grid';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { ErrorState } from '@/components/shared/page-states';
import { StatusBadge } from '@/components/shared/status-badge';
import { TablePagination } from '@/components/shared/table-pagination';
import { UnderlineTabs } from '@/components/shared/underline-tabs';
import { DeliveryFeedbackSkeleton } from '@/components/skeletons';
import { Badge } from '@/components/ui/badge';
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
import { useDebouncedValue } from '@/hooks/use-debounced-value';
import type { Metric, PageSpec } from '@/lib/domain';
import { DeliveryCaseSheet } from './delivery-case-sheet';
import {
  captureDeliveryFeedback,
  deliveryFeedbackPageSizes,
  deliveryFeedbackStatuses,
  fetchDeliveryFeedbackWorkspace,
  requestDeliveryFeedback,
  issueFeedbackFormLink,
  getFeedbackLinkErrorMessage,
  type DeliveryFeedbackPageSize,
  type DeliveryFeedbackRecord,
  type DeliveryFeedbackStatus,
} from './delivery-feedback-workspace-api';

function formatDate(value: string | null) {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? '—'
    : new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeStyle: 'short' }).format(date);
}

function ratingLabel(value: number | null) {
  return value === null ? '—' : `${value.toFixed(1)} / 5`;
}

function requestError(error: unknown) {
  const message = error instanceof Error ? error.message : '';
  if (message.includes('DELIVERY_FEEDBACK_ALREADY_COMPLETED'))
    return 'Feedback has already been captured for this delivery.';
  if (message.includes('DELIVERY_FEEDBACK_VERSION_CONFLICT'))
    return 'This feedback record changed in another session. Refresh before capturing it.';
  if (message.includes('DELIVERY_FEEDBACK_REQUEST_REQUIRED'))
    return 'Create the feedback follow-up first, then capture the response.';
  return 'The delivery or feedback record may have changed, or is outside your authorized branch scope.';
}

export function DeliveryFeedbackWorkspace({ spec }: { spec: PageSpec }) {
  const session = useWorkspaceSession();
  const queryClient = useQueryClient();
  const queryScope = workspaceQueryScope(session);
  const [status, setStatus] = useState<DeliveryFeedbackStatus>('PENDING');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<DeliveryFeedbackPageSize>(25);
  const [captureTarget, setCaptureTarget] = useState<DeliveryFeedbackRecord | null>(null);
  const [openCaseId, setOpenCaseId] = useState<string | null>(null);
  const [rating, setRating] = useState('5');
  const [comments, setComments] = useState('');
  const debouncedSearch = useDebouncedValue(search, 300);
  const query = useQuery({
    queryKey: ['delivery-feedback', ...queryScope, status, debouncedSearch, page, pageSize],
    queryFn: ({ signal }) =>
      fetchDeliveryFeedbackWorkspace({ status, search: debouncedSearch, page, pageSize }, signal),
    placeholderData: keepPreviousData,
    staleTime: 60_000,
  });
  const invalidate = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['delivery-feedback'] }),
      queryClient.invalidateQueries({ queryKey: ['delivery-dashboard'] }),
      queryClient.invalidateQueries({ queryKey: ['delivery-performance'] }),
    ]);
  };
  const requestMutation = useMutation({
    meta: { toast: false },
    mutationFn: (record: DeliveryFeedbackRecord) =>
      requestDeliveryFeedback({
        deliveryCaseId: record.delivery_case_id,
        channel: 'MANUAL',
        requestId: crypto.randomUUID(),
      }),
    onSuccess: async () => {
      await invalidate();
      toast.add({
        type: 'success',
        title: 'Feedback follow-up created',
        description: 'No provider message was sent. Record the customer response after contact.',
      });
    },
    onError: (error) =>
      toast.add({
        type: 'error',
        title: 'Feedback follow-up was not created',
        description: requestError(error),
      }),
  });
  const linkMutation = useMutation({
    meta: { toast: false },
    mutationFn: issueFeedbackFormLink,
    onSuccess: async (result) => {
      // Copying is best-effort: clipboard access is denied in some browsers and
      // over plain HTTP, so the link is always shown as well.
      let copied = false;
      try {
        await globalThis.navigator?.clipboard?.writeText(result.url);
        copied = true;
      } catch {
        copied = false;
      }
      toast.add({
        type: 'success',
        title: copied ? 'Form link copied' : 'Form link ready',
        description: copied
          ? 'Send it to the customer. It works once and expires in 30 days.'
          : result.url,
      });
    },
    onError: (error) =>
      toast.add({
        type: 'error',
        title: 'Form link was not created',
        description: getFeedbackLinkErrorMessage(error),
      }),
  });
  const captureMutation = useMutation({
    meta: { toast: false },
    mutationFn: () => {
      if (!captureTarget) throw new Error('DELIVERY_FEEDBACK_REQUEST_REQUIRED');
      return captureDeliveryFeedback({
        deliveryCaseId: captureTarget.delivery_case_id,
        expectedVersion: captureTarget.version,
        rating: Number(rating),
        comments,
        requestId: crypto.randomUUID(),
      });
    },
    onSuccess: async () => {
      setCaptureTarget(null);
      setComments('');
      await invalidate();
      toast.add({
        type: 'success',
        title: 'Feedback captured',
        description: 'The delivery feedback record and audit trail were updated.',
      });
    },
    onError: (error) =>
      toast.add({
        type: 'error',
        title: 'Feedback was not captured',
        description: requestError(error),
      }),
  });
  const statusLabels: Record<DeliveryFeedbackStatus, string> = {
    PENDING: 'Pending response',
    NOT_REQUESTED: 'Not requested',
    COMPLETED: 'Completed',
    ALL: 'All',
  };
  const metrics = useMemo<Metric[]>(() => {
    const kpis = query.data?.kpis;
    if (!kpis) return [];
    return [
      {
        label: 'Delivered in scope',
        value: String(kpis.eligible_deliveries),
        helper: 'Eligible for feedback',
        icon: PackageCheck,
        tone: 'bg-blue-50 text-blue-600',
      },
      {
        label: 'Not requested',
        value: String(kpis.not_requested),
        helper: 'Follow-up not yet created',
        icon: MessageSquareMore,
        tone: 'bg-slate-100 text-slate-600',
      },
      {
        label: 'Pending response',
        value: String(kpis.pending),
        helper: 'Awaiting manual or link response',
        icon: Clock3,
        tone: kpis.pending > 0 ? 'bg-amber-50 text-amber-600' : 'bg-slate-100 text-slate-600',
      },
      {
        label: 'Completed',
        value: String(kpis.completed),
        helper: `Average ${ratingLabel(kpis.average_rating)}`,
        icon: Star,
        tone: 'bg-emerald-50 text-emerald-600',
      },
    ];
  }, [query.data?.kpis]);

  const header = (
    <PageHeader
      spec={{ ...spec, primaryAction: undefined }}
      actions={
        search ? (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              setSearch('');
              setPage(1);
            }}
          >
            Clear search
          </Button>
        ) : undefined
      }
    />
  );

  if (query.isPending) return <DeliveryFeedbackSkeleton />;
  if (query.isError)
    return (
      <PageShell>
        {header}
        <ErrorState
          title="Delivery feedback is unavailable"
          description="Confirm your Delivery role, branch access and delivery permission."
          reference="GDM-DELIVERY-FEEDBACK"
          onRetry={() => void query.refetch()}
          retrying={query.isFetching}
        />
      </PageShell>
    );

  const kpis = query.data.kpis;
  const responseRate =
    kpis.eligible_deliveries > 0
      ? Math.min(Math.round((kpis.completed / kpis.eligible_deliveries) * 100), 100)
      : 0;
  const requestedRate =
    kpis.eligible_deliveries > 0
      ? Math.min(
          Math.round(((kpis.completed + kpis.pending) / kpis.eligible_deliveries) * 100),
          100,
        )
      : 0;

  return (
    <PageShell>
      {header}
      <UnderlineTabs
        ariaLabel="Feedback status lists"
        value={status}
        onValueChange={(value) => {
          setStatus(value as DeliveryFeedbackStatus);
          setPage(1);
        }}
        tabs={deliveryFeedbackStatuses.map((value) => ({
          value,
          label: statusLabels[value],
          count:
            value === 'PENDING'
              ? kpis.pending
              : value === 'NOT_REQUESTED'
                ? kpis.not_requested
                : value === 'COMPLETED'
                  ? kpis.completed
                  : kpis.eligible_deliveries,
        }))}
      />
      <KpiGrid metrics={metrics} />

      <Card className="border-slate-200/90 shadow-none">
        <CardContent className="grid gap-4 p-4 sm:grid-cols-2">
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-xs">
              <span className="font-medium text-heading-soft">Follow-up coverage</span>
              <span className="tabular-nums text-muted-foreground">
                <span className="font-semibold text-heading">{requestedRate}%</span> (
                {kpis.completed + kpis.pending} / {kpis.eligible_deliveries})
              </span>
            </div>
            <Progress className="h-2 bg-slate-100" value={requestedRate} />
          </div>
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-xs">
              <span className="font-medium text-heading-soft">Responses completed</span>
              <span className="tabular-nums text-muted-foreground">
                <span className="font-semibold text-heading">{responseRate}%</span> (
                {kpis.completed} / {kpis.eligible_deliveries})
              </span>
            </div>
            <Progress className="h-2 bg-slate-100" value={responseRate} />
          </div>
        </CardContent>
      </Card>

      <Card className="sales-consultant-list-card overflow-hidden border-slate-200/90 shadow-none">
        <CardContent className="p-0">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b p-4">
            <div className="relative min-w-0 flex-1 sm:max-w-sm">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={search}
                onChange={(event) => {
                  setSearch(event.target.value);
                  setPage(1);
                }}
                maxLength={160}
                className="h-9 bg-white pr-8 pl-8 text-xs"
                placeholder="Customer, booking number or exact phone"
              />
              {search ? (
                <button
                  type="button"
                  aria-label="Clear search"
                  onClick={() => {
                    setSearch('');
                    setPage(1);
                  }}
                  className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
                >
                  <X className="size-3.5" />
                </button>
              ) : null}
            </div>
            <div className="flex items-center gap-2">
              <Badge variant="outline">{query.data.total} records</Badge>
              <Select
                value={String(pageSize)}
                onValueChange={(value) => {
                  setPageSize(Number(value) as DeliveryFeedbackPageSize);
                  setPage(1);
                }}
              >
                <SelectTrigger className="h-9 w-28 bg-white text-xs [&>span]:truncate">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {deliveryFeedbackPageSizes.map((size) => (
                    <SelectItem key={size} value={String(size)}>
                      {size} rows
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
          <div
            className={`overflow-x-auto transition-opacity ${query.isFetching ? 'opacity-60' : ''}`}
          >
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Delivery / booking</TableHead>
                  <TableHead>Customer</TableHead>
                  <TableHead>Delivered</TableHead>
                  <TableHead>Follow-up</TableHead>
                  <TableHead>Rating</TableHead>
                  <TableHead>Completed</TableHead>
                  <TableHead className="text-right">Action</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {query.data.records.map((record) => (
                  <TableRow
                    key={record.delivery_case_id}
                    className="cursor-pointer hover:bg-slate-50/80"
                    onClick={() => setOpenCaseId(record.delivery_case_id)}
                  >
                    <TableCell>
                      <p className="font-medium text-heading">{record.booking_number}</p>
                      <p className="text-xs text-muted-foreground">
                        #{record.delivery_case_id.slice(0, 8).toUpperCase()}
                      </p>
                    </TableCell>
                    <TableCell>
                      <p className="font-medium text-heading">{record.customer_name}</p>
                      <p className="text-xs text-muted-foreground">
                        {record.phone ?? 'Phone unavailable'}
                      </p>
                    </TableCell>
                    <TableCell className="whitespace-nowrap text-xs">
                      {formatDate(record.delivered_at)}
                    </TableCell>
                    <TableCell>
                      <StatusBadge value={record.status} />
                      <p className="mt-1 text-xs text-muted-foreground">
                        {record.channel ?? 'Not selected'}
                      </p>
                    </TableCell>
                    <TableCell>
                      {record.rating ? (
                        <span className="inline-flex items-center gap-1 font-medium text-heading">
                          <Star className="size-3.5 fill-amber-400 text-amber-500" />
                          {record.rating}/5
                        </span>
                      ) : (
                        '—'
                      )}
                    </TableCell>
                    <TableCell className="max-w-56 text-xs">
                      <p className="whitespace-nowrap">{formatDate(record.completed_at)}</p>
                      {record.comments ? (
                        <p className="mt-1 line-clamp-2 text-xs text-muted-foreground">
                          {record.comments}
                        </p>
                      ) : null}
                    </TableCell>
                    <TableCell className="text-right" onClick={(event) => event.stopPropagation()}>
                      {record.status === 'NOT_REQUESTED' ? (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={requestMutation.isPending}
                          onClick={() => requestMutation.mutate(record)}
                        >
                          <MessageSquarePlus className="size-4" /> Create follow-up
                        </Button>
                      ) : null}
                      {record.status === 'PENDING' ? (
                        <div className="flex justify-end gap-2">
                          {/* The customer fills this in themselves; capturing it
                              by phone stays available for those who will not. */}
                          {record.feedback_request_id ? (
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={linkMutation.isPending}
                              onClick={() =>
                                linkMutation.mutate({
                                  feedbackRequestId: record.feedback_request_id as string,
                                })
                              }
                            >
                              <LinkIcon className="size-4" /> Get form link
                            </Button>
                          ) : null}
                          <Button
                            size="sm"
                            disabled={captureMutation.isPending}
                            onClick={() => {
                              setCaptureTarget(record);
                              setRating('5');
                              setComments('');
                            }}
                          >
                            Capture feedback
                          </Button>
                        </div>
                      ) : null}
                      {record.status === 'COMPLETED' ? (
                        <span className="text-xs text-muted-foreground">Recorded</span>
                      ) : null}
                    </TableCell>
                  </TableRow>
                ))}
                {!query.data.records.length ? (
                  <TableRow>
                    <TableCell
                      colSpan={7}
                      className="h-44 text-center text-sm text-muted-foreground"
                    >
                      No delivered customers match this feedback queue.
                    </TableCell>
                  </TableRow>
                ) : null}
              </TableBody>
            </Table>
          </div>
          <TablePagination
            page={page}
            pageSize={pageSize}
            total={query.data.total}
            onPageChange={setPage}
            onPageSizeChange={(size) => {
              setPageSize(size as DeliveryFeedbackPageSize);
              setPage(1);
            }}
          />
        </CardContent>
      </Card>
      {captureTarget ? (
        <FormDialog
          open
          onOpenChange={(open) => {
            if (!open && !captureMutation.isPending) setCaptureTarget(null);
          }}
          title="Capture delivery feedback"
          description="Record the customer response after a real contact. This does not send any message."
          size="md"
          submitLabel="Save feedback"
          pending={captureMutation.isPending}
          onSubmit={(event) => {
            event.preventDefault();
            captureMutation.mutate();
          }}
        >
          <FormDialogSection title="Response" columns={1}>
            <FormDialogField label="Rating" required>
              <Select value={rating} onValueChange={setRating}>
                <SelectTrigger className="w-full [&>span]:truncate" aria-label="Rating">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {[5, 4, 3, 2, 1].map((value) => (
                    <SelectItem key={value} value={String(value)}>
                      {value} / 5
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </FormDialogField>
            <FormDialogField label="Customer comments" optional>
              <Textarea
                value={comments}
                maxLength={4000}
                onChange={(event) => setComments(event.target.value)}
                placeholder="What did the customer say?"
              />
            </FormDialogField>
          </FormDialogSection>
        </FormDialog>
      ) : null}
      <DeliveryCaseSheet caseId={openCaseId} onClose={() => setOpenCaseId(null)} />
    </PageShell>
  );
}
