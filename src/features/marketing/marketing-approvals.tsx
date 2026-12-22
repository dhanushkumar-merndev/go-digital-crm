'use client';

import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { CalendarClock, Check, CheckCheck, Hourglass, Undo2, X } from 'lucide-react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useState } from 'react';
import { KpiGrid } from '@/components/shared/kpi-grid';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { UnderlineTabs } from '@/components/shared/underline-tabs';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import type { Metric, PageSpec } from '@/lib/domain';
import { retryRpcRead } from '@/lib/supabase/read-rpc';
import { cn } from '@/lib/utils';
import {
  approvalDetail,
  approvalKindLabels,
  approvalViews,
  decideMarketingItem,
  fetchMarketingApprovals,
  platformLabels,
  withdrawMarketingApproval,
  type ApprovalView,
  type MarketingApproval,
} from './marketing-desk-api';
import {
  dateTime,
  PostPicture,
  TextDialog,
  useMarketingAction,
  whole,
} from './marketing-desk-shared';
import { useObjectImageUrls } from '@/lib/media-urls';
import { PostGroupSheet } from './post-group-sheet';

// Approvals (owner plan 2026-12-17): everything an Executive asked to publish or send, for the
// Digital Marketing Manager to approve or send back with a reason. The Executive sees their own
// requests and can take one back while it waits.

const tableHead = 'h-9 bg-slate-50 text-xs font-semibold uppercase tracking-wide text-heading-soft';
const viewLabels: Record<ApprovalView, string> = {
  PENDING: 'Waiting',
  MINE: 'Asked by me',
  DECIDED: 'Decided',
  ALL: 'All',
};
const statusTone: Record<string, 'warning' | 'success' | 'destructive' | 'secondary'> = {
  PENDING: 'warning',
  APPROVED: 'success',
  REJECTED: 'destructive',
  WITHDRAWN: 'secondary',
};
const statusLabels: Record<string, string> = {
  PENDING: 'Waiting',
  APPROVED: 'Approved',
  REJECTED: 'Not approved',
  WITHDRAWN: 'Taken back',
};

const channelLabels: Record<string, string> = { EMAIL: 'Email', SMS: 'SMS', WHATSAPP: 'WhatsApp' };

function detailText(row: MarketingApproval) {
  const detail = approvalDetail(row);
  if (row.kind === 'BULK_CAMPAIGN')
    return [
      `${whole(detail.recipients ?? 0)} people`,
      detail.temperatures.length
        ? detail.temperatures
            .map((item) => `${item.charAt(0)}${item.slice(1).toLowerCase()}`)
            .join(', ') + ' leads'
        : 'every temperature',
      channelLabels[detail.channel ?? ''] ?? detail.channel,
    ]
      .filter(Boolean)
      .join(' · ');
  return detail.platforms.map((platform) => platformLabels[platform] ?? platform).join(', ');
}

export function MarketingApprovals({ spec, role }: { spec: PageSpec; role: string }) {
  const session = useWorkspaceSession();
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const initial = (searchParams.get('view') ?? 'PENDING').toUpperCase() as ApprovalView;
  // The tab lives in the URL, so a KPI tile or a shared link opens the same list.
  const view: ApprovalView = approvalViews.includes(initial) ? initial : 'PENDING';
  const [rejecting, setRejecting] = useState<MarketingApproval | null>(null);
  const [openGroup, setOpenGroup] = useState<string | null>(null);
  const approvals = useQuery({
    queryKey: ['marketing-desk', 'approvals', ...workspaceQueryScope(session), view],
    queryFn: ({ signal }) => fetchMarketingApprovals(view, signal),
    placeholderData: keepPreviousData,
    retry: retryRpcRead,
  });
  const decide = useMarketingAction(decideMarketingItem, (input) =>
    input.approve ? 'Approved; it goes out as planned' : 'Sent back with your reason',
  );
  const withdraw = useMarketingAction(withdrawMarketingApproval, 'Taken back');
  const changeView = (next: ApprovalView) => {
    const params = new URLSearchParams(searchParams.toString());
    params.set('view', next);
    router.replace(`${pathname}?${params.toString()}`, { scroll: false });
  };
  const data = approvals.data;
  // "Asked by me" is the Executive's own list; the Manager approves rather than asks.
  const views = approvalViews.filter((value) => value !== 'MINE' || data?.is_lead === false);
  const late = (data?.rows ?? []).filter(
    (row) =>
      row.status === 'PENDING' &&
      row.scheduled_for &&
      new Date(row.scheduled_for).getTime() < approvals.dataUpdatedAt,
  ).length;
  const oldestWaiting = (data?.rows ?? [])
    .filter((row) => row.status === 'PENDING')
    .reduce<number | null>((oldest, row) => {
      const at = new Date(row.requested_at).getTime();
      return oldest === null || at < oldest ? at : oldest;
    }, null);
  const waitingFor = (at: number) => {
    const hours = Math.max(0, Math.round((approvals.dataUpdatedAt - at) / 3_600_000));
    return hours < 1
      ? 'under an hour'
      : hours < 48
        ? `${hours} h`
        : `${Math.round(hours / 24)} days`;
  };
  const metrics: Metric[] = data
    ? [
        {
          label: 'Waiting',
          value: whole(data.counts.PENDING ?? 0),
          helper: data.is_lead ? 'For you to decide' : 'With the Manager',
          icon: Hourglass,
          tone: 'bg-amber-50 text-amber-700',
          href: `${pathname}?view=PENDING`,
        },
        {
          label: 'Past their time',
          value: view === 'PENDING' || view === 'ALL' ? whole(late) : '—',
          helper:
            view === 'PENDING' || view === 'ALL'
              ? 'Go out as soon as approved'
              : 'Open Waiting to see',
          icon: CalendarClock,
          tone: late ? 'bg-rose-50 text-rose-700' : 'bg-slate-50 text-slate-600',
        },
        {
          label: 'Waiting longest',
          value: oldestWaiting === null ? '—' : waitingFor(oldestWaiting),
          helper: oldestWaiting === null ? 'Nothing waiting on this list' : 'Since it was asked',
          icon: Hourglass,
          tone: 'bg-orange-50 text-orange-700',
        },
        {
          label: 'Decided',
          value: whole(data.counts.DECIDED ?? 0),
          helper: 'Approved or sent back',
          icon: CheckCheck,
          tone: 'bg-emerald-50 text-emerald-700',
          href: `${pathname}?view=DECIDED`,
        },
      ]
    : [];
  const pictures = useObjectImageUrls(
    (data?.rows ?? []).map((row) => approvalDetail(row).pictureFileId),
  );
  const open = (row: MarketingApproval) => {
    if (row.kind === 'POST_GROUP') setOpenGroup(row.resource_id);
    else if (row.kind === 'BULK_CAMPAIGN')
      router.push(`/${role}/bulk-campaigns?campaign=${row.resource_id}`);
    else if (row.kind === 'DRIP_CAMPAIGN') router.push(`/${role}/drip-campaigns`);
    else router.push(`/${role}/automations`);
  };
  return (
    <PageShell>
      <PageHeader spec={{ ...spec, primaryAction: undefined }} />
      <UnderlineTabs
        ariaLabel="Approvals"
        tabs={views.map((value) => ({
          value,
          label: viewLabels[value],
          count: data?.counts[value],
        }))}
        value={view}
        onValueChange={changeView}
      />
      {approvals.isError ? (
        <ErrorState
          title="Approvals could not be loaded"
          reference="GDM-MARKETING-APPROVALS"
          onRetry={() => void approvals.refetch()}
          retrying={approvals.isFetching}
        />
      ) : !data ? (
        <Skeleton className="h-80 rounded-xl" />
      ) : (
        <>
          <KpiGrid metrics={metrics} className="xl:grid-cols-4" />
          <div className="sales-consultant-list-card overflow-hidden rounded-xl border border-slate-200/90 bg-white">
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className={cn(tableHead, 'pl-4')}>What</TableHead>
                    <TableHead className={tableHead}>Asked by</TableHead>
                    <TableHead className={tableHead}>Goes out</TableHead>
                    <TableHead className={tableHead}>Status</TableHead>
                    <TableHead className={cn(tableHead, 'pr-4 text-right')} />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data.rows.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={5}>
                        <EmptyState
                          bare
                          title={view === 'PENDING' ? 'Nothing is waiting' : 'Nothing here'}
                          description={
                            view === 'PENDING'
                              ? data.is_lead
                                ? 'When an Executive asks to publish or send, it shows here.'
                                : 'Your requests to the Manager show here.'
                              : undefined
                          }
                        />
                      </TableCell>
                    </TableRow>
                  ) : (
                    data.rows.map((row) => (
                      <TableRow key={row.id} className="hover:bg-slate-50/80">
                        <TableCell className="max-w-[34rem] pl-4">
                          <button
                            type="button"
                            onClick={() => open(row)}
                            className="flex items-start gap-3 text-left"
                          >
                            {row.kind === 'POST_GROUP' || row.kind === 'BULK_CAMPAIGN' ? (
                              <PostPicture
                                url={(() => {
                                  const file = approvalDetail(row).pictureFileId;
                                  return file ? pictures.data?.[file] : null;
                                })()}
                                size={48}
                                label={row.title}
                              />
                            ) : null}
                            <span className="min-w-0">
                              <span
                                className="block truncate font-medium text-heading hover:underline"
                                title={row.title}
                              >
                                {row.title}
                              </span>
                              <span className="block text-xs text-muted-foreground">
                                {approvalKindLabels[row.kind] ?? row.kind}
                                {detailText(row) ? ` · ${detailText(row)}` : ''}
                                {row.branch ? ` · ${row.branch}` : ''}
                              </span>
                              {approvalDetail(row).text ? (
                                <span className="mt-0.5 line-clamp-2 text-xs text-heading-soft">
                                  {approvalDetail(row).text}
                                </span>
                              ) : null}
                              {row.note ? (
                                <span className="mt-0.5 block text-xs text-heading-soft">
                                  Note: “{row.note}”
                                </span>
                              ) : null}
                            </span>
                          </button>
                        </TableCell>
                        <TableCell className="text-xs">
                          <span className="block text-heading">{row.requested_by_name ?? '—'}</span>
                          <span className="block text-muted-foreground">
                            {dateTime(row.requested_at)}
                          </span>
                        </TableCell>
                        <TableCell className="text-xs">
                          {row.scheduled_for ? dateTime(row.scheduled_for) : 'As soon as approved'}
                          {row.status === 'PENDING' &&
                          row.scheduled_for &&
                          new Date(row.scheduled_for).getTime() < approvals.dataUpdatedAt ? (
                            <span className="mt-0.5 block font-medium text-amber-700">
                              Late: goes out on approval
                            </span>
                          ) : null}
                        </TableCell>
                        <TableCell>
                          <Badge
                            variant={statusTone[row.status] ?? 'secondary'}
                            className="rounded px-2 py-0 text-xs"
                          >
                            {statusLabels[row.status] ?? row.status}
                          </Badge>
                          {row.decision_note ? (
                            <span
                              className="mt-0.5 block max-w-56 truncate text-xs text-heading-soft"
                              title={row.decision_note}
                            >
                              {row.decision_note}
                            </span>
                          ) : row.decided_by_name ? (
                            <span className="mt-0.5 block text-xs text-muted-foreground">
                              by {row.decided_by_name}
                            </span>
                          ) : null}
                        </TableCell>
                        <TableCell className="pr-4 text-right">
                          {row.status === 'PENDING' && data.is_lead ? (
                            <span className="inline-flex gap-1.5">
                              <Button
                                size="sm"
                                variant="outline"
                                disabled={decide.isPending}
                                onClick={() => setRejecting(row)}
                              >
                                <X className="size-3.5" />
                                Not approved
                              </Button>
                              <Button
                                size="sm"
                                disabled={decide.isPending}
                                onClick={() =>
                                  decide.mutate({ approvalId: row.id, approve: true, note: null })
                                }
                                aria-label={`Approve ${row.title}`}
                              >
                                <Check className="size-3.5" />
                                Approve
                              </Button>
                            </span>
                          ) : row.status === 'PENDING' && row.requested_by === session?.userId ? (
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={withdraw.isPending}
                              onClick={() => withdraw.mutate(row.id)}
                            >
                              <Undo2 className="size-3.5" />
                              Take back
                            </Button>
                          ) : null}
                        </TableCell>
                      </TableRow>
                    ))
                  )}
                </TableBody>
              </Table>
            </div>
          </div>
        </>
      )}
      {rejecting ? (
        <TextDialog
          title={`Not approve · ${rejecting.title}`}
          description="The person who asked sees your reason and can fix it."
          label="Reason"
          submitLabel="Send back"
          minLength={3}
          pending={decide.isPending}
          onClose={() => setRejecting(null)}
          onSubmit={(reason) =>
            decide.mutate(
              { approvalId: rejecting.id, approve: false, note: reason },
              { onSuccess: () => setRejecting(null) },
            )
          }
        />
      ) : null}
      {openGroup ? (
        <PostGroupSheet
          groupId={openGroup}
          onClose={() => setOpenGroup(null)}
          onEdit={() => router.push(`/${role}/content-planner?group=${openGroup}`)}
        />
      ) : null}
    </PageShell>
  );
}
