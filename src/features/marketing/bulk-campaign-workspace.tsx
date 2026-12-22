'use client';

import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { BadgeCheck, CircleAlert, Plus, Search, Send, Users } from 'lucide-react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useDeferredValue, useState } from 'react';
import { FormDialog, FormDialogField, FormDialogSection } from '@/components/shared/form-dialog';
import { KpiGrid } from '@/components/shared/kpi-grid';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { TablePagination } from '@/components/shared/table-pagination';
import { UnderlineTabs } from '@/components/shared/underline-tabs';
import { Button } from '@/components/ui/button';
import { DatePickerInput } from '@/components/ui/date-picker-input';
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
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { toast } from '@/components/ui/toast';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import type { Metric, PageSpec } from '@/lib/domain';
import { useObjectImageUrls } from '@/lib/media-urls';
import { useDebouncedValue } from '@/hooks/use-debounced-value';
import { retryRpcRead } from '@/lib/supabase/read-rpc';
import { cn } from '@/lib/utils';
import {
  customerDripTemplateOptionsKey,
  fetchCustomerDripTemplateOptions,
} from '@/features/customers/customer-drip-api';
import { fetchMarketingAssetLibrary, marketingAssetLibraryKey } from './ai-image-creation-api';
import { AssetPicker } from './asset-picker';
import {
  bulkChannels,
  bulkFailureText,
  bulkViews,
  cancelBulkCampaign,
  createBulkCampaign,
  fetchBulkCampaignDetail,
  fetchBulkCampaignsPage,
  getBulkCampaignErrorMessage,
  type BulkAudienceFilter,
  type BulkCampaignRow,
  type BulkChannel,
  type BulkView,
} from './bulk-campaign-api';
import {
  countBulkAudience,
  decideMarketingItem,
  fetchComposerOptions,
  withdrawMarketingApproval,
} from './marketing-desk-api';
import {
  dateTime,
  istDate,
  PlanStatusBadge,
  PostPicture,
  TextDialog,
  useMarketingAction,
  whole,
} from './marketing-desk-shared';

// Bulk Campaigns (owner review 2026-12-17): one WhatsApp, email or SMS to many leads, now or at a
// set time. The form shows "About N people" from the same query that creates the campaign; an
// Executive's send waits for the Manager. HOT goes first and DORMANT never (AGENTS §9.7).

const tableHead =
  'h-9 bg-slate-50 text-[11px] font-semibold uppercase tracking-wide text-heading-soft';
const channelLabels: Record<string, string> = { EMAIL: 'Email', SMS: 'SMS', WHATSAPP: 'WhatsApp' };
const viewLabels: Record<BulkView, string> = {
  WAITING: 'Waiting',
  SCHEDULED: 'Scheduled',
  SENDING: 'Sending',
  FINISHED: 'Finished',
  ALL: 'All',
};
const lifecycleChoices = [
  'New',
  'Contacted',
  'Qualified',
  'Appointment Scheduled',
  'Transferred to Sales',
  'Lost',
] as const;
const temperatureChoices = ['HOT', 'WARM', 'COLD'] as const;

function audienceText(audience: Record<string, unknown> | null | undefined) {
  const filter = (audience ?? {}) as BulkAudienceFilter;
  const parts = [
    filter.temperature?.length
      ? filter.temperature
          .map((item) => `${item.charAt(0)}${item.slice(1).toLowerCase()}`)
          .join(', ') + ' leads'
      : 'every temperature',
    filter.lifecycle_status?.length ? filter.lifecycle_status.join(', ') : null,
    filter.created_within_days ? `leads from the last ${filter.created_within_days} days` : null,
  ];
  return parts.filter(Boolean).join(' · ');
}

export function BulkCampaignWorkspace({ spec }: { spec: PageSpec }) {
  const session = useWorkspaceSession();
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const initial = (searchParams.get('view') ?? 'ALL').toUpperCase() as BulkView;
  const [view, setView] = useState<BulkView>(bulkViews.includes(initial) ? initial : 'ALL');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  // Page-local search and filters, all applied on the server (AGENTS §11.2).
  const [searchInput, setSearchInput] = useState('');
  const search = useDebouncedValue(searchInput.trim(), 300);
  const [channel, setChannel] = useState<BulkChannel | 'ALL'>('ALL');
  const [branchId, setBranchId] = useState('ALL');
  const filtered = search !== '' || channel !== 'ALL' || branchId !== 'ALL';
  const options = useQuery({
    queryKey: ['marketing-desk', 'composer-options'],
    queryFn: ({ signal }) => fetchComposerOptions(signal),
    retry: retryRpcRead,
    staleTime: 300_000,
  });
  const branches = options.data?.branches ?? [];
  const [creating, setCreating] = useState<{ day: string } | null>(
    searchParams.get('new') ? { day: searchParams.get('day') ?? '' } : null,
  );
  const [openId, setOpenId] = useState<string | null>(searchParams.get('campaign'));
  const [rejecting, setRejecting] = useState<{ id: string; name: string } | null>(null);
  const workspace = useQuery({
    queryKey: [
      'bulk-campaign-workspace',
      ...workspaceQueryScope(session),
      view,
      page,
      pageSize,
      search,
      channel,
      branchId,
    ],
    queryFn: ({ signal }) =>
      fetchBulkCampaignsPage(
        {
          view,
          page,
          pageSize,
          search,
          channel: channel === 'ALL' ? null : channel,
          branchId: branchId === 'ALL' ? null : branchId,
        },
        signal,
      ),
    placeholderData: keepPreviousData,
    retry: retryRpcRead,
    // Progress moves as the worker sends.
    refetchInterval: 15_000,
  });
  const decide = useMarketingAction(decideMarketingItem, (input) =>
    input.approve ? 'Approved; it sends at its time' : 'Sent back with your reason',
  );
  const withdraw = useMarketingAction(withdrawMarketingApproval, 'Taken back; nothing is sent');
  const setParam = (key: string, value: string | null) => {
    const params = new URLSearchParams(searchParams.toString());
    if (value) params.set(key, value);
    else params.delete(key);
    router.replace(`${pathname}?${params.toString()}`, { scroll: false });
  };
  const data = workspace.data;
  const isLead = data?.is_lead ?? false;
  const metrics: Metric[] = data
    ? [
        {
          label: 'Sent this month',
          value: whole(data.kpis.sent_month),
          helper: 'Messages the provider accepted',
          icon: Send,
          tone: 'bg-blue-50 text-blue-700',
        },
        {
          label: 'People reached this month',
          value: whole(data.kpis.people_month),
          helper: 'Each customer counted once',
          icon: Users,
          tone: 'bg-emerald-50 text-emerald-700',
        },
        {
          label: 'Not delivered this month',
          value: whole(data.kpis.failed_month),
          helper: data.kpis.failed_month ? 'Open a campaign to see why' : 'Nothing failed',
          icon: CircleAlert,
          tone: data.kpis.failed_month ? 'bg-rose-50 text-rose-700' : 'bg-slate-50 text-slate-600',
        },
        {
          label: 'Waiting for approval',
          value: whole(data.kpis.waiting),
          helper: isLead ? 'Sends waiting for you' : 'Waiting for the Manager',
          icon: BadgeCheck,
          tone: data.kpis.waiting ? 'bg-amber-50 text-amber-700' : 'bg-slate-50 text-slate-600',
        },
      ]
    : [];

  return (
    <PageShell>
      <PageHeader
        spec={{ ...spec, primaryAction: undefined }}
        actions={
          <Button onClick={() => setCreating({ day: '' })}>
            <Plus className="size-4" />
            New bulk send
          </Button>
        }
      />
      <UnderlineTabs
        ariaLabel="Bulk campaigns"
        tabs={bulkViews.map((value) => ({
          value,
          label: viewLabels[value],
          count: data?.counts[value],
        }))}
        value={view}
        onValueChange={(next) => {
          setView(next);
          setPage(1);
          setParam('view', next);
        }}
      />
      {workspace.isError ? (
        <ErrorState
          title="Bulk campaigns could not be loaded"
          description="Try again. If it keeps failing, your marketing permission may have changed."
          reference="GDM-MARKETING-BULK"
          onRetry={() => void workspace.refetch()}
          retrying={workspace.isFetching}
        />
      ) : !data ? (
        <Skeleton className="h-96 rounded-xl" />
      ) : (
        <>
          <KpiGrid metrics={metrics} />
          <div className="sales-consultant-list-card overflow-hidden rounded-xl border border-slate-200/90 bg-white">
            <div className="flex flex-wrap items-end gap-3 border-b border-slate-100 px-4 py-3">
              <label className="grid min-w-56 flex-1 gap-1 text-xs font-medium text-heading-soft">
                Search
                <span className="relative">
                  <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                  <Input
                    value={searchInput}
                    maxLength={100}
                    onChange={(event) => {
                      setSearchInput(event.target.value);
                      setPage(1);
                    }}
                    placeholder="Campaign name"
                    className="h-8 bg-white pl-8 text-sm"
                  />
                </span>
              </label>
              <label className="grid w-40 gap-1 text-xs font-medium text-heading-soft">
                Channel
                <Select
                  value={channel}
                  onValueChange={(value) => {
                    setChannel(value as BulkChannel | 'ALL');
                    setPage(1);
                  }}
                >
                  <SelectTrigger className="h-8 w-full bg-white text-sm" aria-label="Channel">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="ALL">Every channel</SelectItem>
                    {bulkChannels.map((item) => (
                      <SelectItem key={item} value={item}>
                        {channelLabels[item] ?? item}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </label>
              {branches.length > 1 ? (
                <label className="grid w-52 gap-1 text-xs font-medium text-heading-soft">
                  Showroom
                  <Select
                    value={branchId}
                    onValueChange={(value) => {
                      setBranchId(String(value));
                      setPage(1);
                    }}
                  >
                    <SelectTrigger
                      className="h-8 w-full bg-white text-sm [&>span]:truncate"
                      aria-label="Showroom"
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="ALL">Every showroom</SelectItem>
                      {branches.map((branch) => (
                        <SelectItem key={branch.id} value={branch.id}>
                          {branch.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </label>
              ) : null}
              {filtered ? (
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-8"
                  onClick={() => {
                    setSearchInput('');
                    setChannel('ALL');
                    setBranchId('ALL');
                    setPage(1);
                  }}
                >
                  Clear filters
                </Button>
              ) : null}
            </div>
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className={cn(tableHead, 'pl-4')}>Campaign</TableHead>
                    <TableHead className={tableHead}>When</TableHead>
                    <TableHead className={tableHead}>People</TableHead>
                    <TableHead className={tableHead}>Status</TableHead>
                    <TableHead className={cn(tableHead, 'pr-4 text-right')} />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data.records.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={5}>
                        <EmptyState
                          bare
                          title={filtered ? 'No bulk sends match' : 'No bulk sends here'}
                          description={
                            filtered
                              ? 'Change the search or clear the filters.'
                              : 'Press New bulk send to message many leads at once.'
                          }
                        />
                      </TableCell>
                    </TableRow>
                  ) : (
                    data.records.map((row) => (
                      <CampaignRow
                        key={row.id}
                        row={row}
                        isLead={isLead}
                        viewer={data.viewer_id}
                        busy={decide.isPending || withdraw.isPending}
                        onOpen={() => {
                          setOpenId(row.id);
                          setParam('campaign', row.id);
                        }}
                        onApprove={() =>
                          decide.mutate({ approvalId: row.approval_id!, approve: true, note: null })
                        }
                        onReject={() => setRejecting({ id: row.approval_id!, name: row.name })}
                        onTakeBack={() => withdraw.mutate(row.approval_id!)}
                      />
                    ))
                  )}
                </TableBody>
              </Table>
            </div>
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
          </div>
        </>
      )}
      {creating ? (
        <CreateCampaignDialog
          isLead={isLead}
          day={creating.day}
          onClose={() => {
            setCreating(null);
            if (searchParams.get('new')) {
              const params = new URLSearchParams(searchParams.toString());
              params.delete('new');
              params.delete('day');
              router.replace(`${pathname}?${params.toString()}`, { scroll: false });
            }
          }}
        />
      ) : null}
      {openId ? (
        <CampaignSheet
          campaignId={openId}
          onClose={() => {
            setOpenId(null);
            setParam('campaign', null);
          }}
        />
      ) : null}
      {rejecting ? (
        <TextDialog
          title={`Not approve · ${rejecting.name}`}
          description="The person who asked sees your reason. Nothing is sent."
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
    </PageShell>
  );
}

function CampaignRow({
  row,
  isLead,
  viewer,
  busy,
  onOpen,
  onApprove,
  onReject,
  onTakeBack,
}: {
  row: BulkCampaignRow;
  isLead: boolean;
  viewer: string;
  busy: boolean;
  onOpen: () => void;
  onApprove: () => void;
  onReject: () => void;
  onTakeBack: () => void;
}) {
  const client = useQueryClient();
  const cancel = useMutation({
    meta: { toast: false },
    mutationFn: cancelBulkCampaign,
    onSuccess: (stopped) => {
      toast.add({
        type: 'success',
        title: 'Campaign cancelled',
        description: `${whole(stopped)} not yet sent are stopped. Messages already going out finish.`,
      });
      void client.invalidateQueries({ queryKey: ['bulk-campaign-workspace'] });
    },
    onError: (error) =>
      toast.add({
        type: 'error',
        title: 'Not cancelled',
        description: getBulkCampaignErrorMessage(error),
      }),
  });
  const waiting = row.status === 'PENDING_APPROVAL' && row.approval_id;
  return (
    <TableRow className="hover:bg-slate-50/80">
      <TableCell className="max-w-[30rem] pl-4">
        <button type="button" onClick={onOpen} className="block text-left">
          <span
            className="block truncate font-medium text-heading hover:underline"
            title={row.name}
          >
            {row.name}
          </span>
          <span className="block truncate text-xs text-muted-foreground">
            {channelLabels[row.channel] ?? row.channel} · {audienceText(row.audience)}
            {row.branch ? ` · ${row.branch}` : ''}
          </span>
        </button>
      </TableCell>
      <TableCell className="text-xs">
        <span className="block text-heading">
          {row.scheduled_for ? dateTime(row.scheduled_for) : 'As soon as approved'}
        </span>
        <span className="block text-muted-foreground">by {row.created_by_name ?? '—'}</span>
      </TableCell>
      <TableCell className="text-xs">
        <span className="block font-medium text-heading">{whole(row.recipient_count)} people</span>
        <span className="block text-muted-foreground">
          {whole(row.sent)} sent
          {row.failed ? ` · ${whole(row.failed)} not delivered` : ''}
          {row.pending ? ` · ${whole(row.pending)} to go` : ''}
        </span>
        {row.recipient_count > 0 &&
        (row.sent > 0 || row.status === 'RUNNING' || row.status === 'COMPLETED') ? (
          <Progress
            className="mt-1 h-1 w-24 bg-slate-100"
            value={Math.min(Math.round((row.sent / row.recipient_count) * 100), 100)}
          />
        ) : null}
      </TableCell>
      <TableCell>
        <PlanStatusBadge status={row.status} />
        {row.status === 'REJECTED' && row.rejection_reason ? (
          <span
            className="mt-0.5 block max-w-56 truncate text-xs text-rose-700"
            title={row.rejection_reason}
          >
            Reason: {row.rejection_reason}
          </span>
        ) : row.approved_by_name ? (
          <span className="mt-0.5 block text-xs text-muted-foreground">
            Approved by {row.approved_by_name}
          </span>
        ) : null}
      </TableCell>
      <TableCell className="pr-4 text-right">
        {waiting && isLead ? (
          <span className="inline-flex gap-1.5">
            <Button size="sm" variant="outline" disabled={busy} onClick={onReject}>
              Not approved
            </Button>
            <Button size="sm" disabled={busy} onClick={onApprove}>
              Approve
            </Button>
          </span>
        ) : waiting && row.created_by === viewer ? (
          <Button size="sm" variant="outline" disabled={busy} onClick={onTakeBack}>
            Take back
          </Button>
        ) : ['QUEUED', 'RUNNING'].includes(row.status) && (isLead || row.created_by === viewer) ? (
          <Button
            size="sm"
            variant="outline"
            disabled={cancel.isPending}
            onClick={() => cancel.mutate(row.id)}
          >
            Cancel
          </Button>
        ) : null}
      </TableCell>
    </TableRow>
  );
}

function CampaignSheet({ campaignId, onClose }: { campaignId: string; onClose: () => void }) {
  const detail = useQuery({
    queryKey: ['bulk-campaign-workspace', 'detail', campaignId],
    queryFn: ({ signal }) => fetchBulkCampaignDetail(campaignId, signal),
    retry: retryRpcRead,
  });
  const pictures = useObjectImageUrls([detail.data?.picture_file_id]);
  const data = detail.data;
  const statusRows: Array<[string, string]> = [
    ['SENT', 'Sent'],
    ['QUEUED', 'To go'],
    ['SENDING', 'Going out now'],
    ['FAILED', 'Not delivered'],
    ['CANCELLED', 'Skipped or cancelled'],
  ];
  return (
    <Sheet open onOpenChange={(open) => !open && onClose()}>
      <SheetContent className="flex w-full flex-col gap-0 p-0 sm:max-w-xl">
        <SheetHeader className="border-b px-6 py-4 pr-12">
          <div className="flex flex-wrap items-center gap-2">
            <SheetTitle>{data?.name ?? 'Bulk send'}</SheetTitle>
            {data ? <PlanStatusBadge status={data.status} /> : null}
          </div>
          <SheetDescription>
            {data
              ? `${channelLabels[data.channel] ?? data.channel} · ${data.scheduled_for ? `sends ${dateTime(data.scheduled_for)}` : 'sends as soon as approved'} · ${data.branch ?? 'every branch'}`
              : 'Loading…'}
          </SheetDescription>
        </SheetHeader>
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto bg-slate-50/40 px-6 py-5">
          {detail.isError ? (
            <ErrorState
              title="This send could not be opened"
              description="It may belong to a branch you cannot see."
              reference="GDM-MARKETING-BULK-DETAIL"
              onRetry={() => void detail.refetch()}
              retrying={detail.isFetching}
            />
          ) : !data ? (
            <Skeleton className="h-72 rounded-xl" />
          ) : (
            <>
              {data.rejection_reason ? (
                <p className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800">
                  Not approved: {data.rejection_reason}
                </p>
              ) : null}
              <div className="flex gap-3 rounded-xl border border-slate-200/90 bg-white p-4">
                <PostPicture
                  url={data.picture_file_id ? pictures.data?.[data.picture_file_id] : null}
                  size={64}
                  label={data.name}
                />
                <dl className="grid flex-1 grid-cols-2 gap-x-4 gap-y-2 text-xs">
                  <dt className="text-heading-soft">Template</dt>
                  <dd className="text-heading">{data.template ?? '—'}</dd>
                  <dt className="text-heading-soft">Audience</dt>
                  <dd className="text-heading">{audienceText(data.audience)}</dd>
                  <dt className="text-heading-soft">Written by</dt>
                  <dd className="text-heading">{data.created_by_name ?? '—'}</dd>
                  <dt className="text-heading-soft">Approved by</dt>
                  <dd className="text-heading">{data.approved_by_name ?? 'Not yet'}</dd>
                </dl>
              </div>
              <div className="rounded-xl border border-slate-200/90 bg-white">
                <p className="border-b px-4 py-2.5 text-sm font-semibold text-heading">
                  {whole(data.recipient_count)} people
                </p>
                <ul className="divide-y divide-slate-100 text-sm">
                  {statusRows.map(([key, label]) => (
                    <li key={key} className="flex justify-between px-4 py-2">
                      <span className="text-heading-soft">{label}</span>
                      <span className="font-medium tabular-nums text-heading">
                        {whole(data.by_status[key] ?? 0)}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
              {data.failures.length ? (
                <div className="rounded-xl border border-slate-200/90 bg-white">
                  <p className="border-b px-4 py-2.5 text-sm font-semibold text-heading">
                    Why some were not sent
                  </p>
                  <ul className="divide-y divide-slate-100 text-sm">
                    {data.failures.map((failure) => (
                      <li key={failure.code} className="flex justify-between gap-3 px-4 py-2">
                        <span className="text-heading-soft">{bulkFailureText(failure.code)}</span>
                        <span className="shrink-0 font-medium tabular-nums text-heading">
                          {whole(failure.people)}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </>
          )}
        </div>
        <SheetFooter className="border-t bg-slate-50/60 px-6 py-3.5">
          <Button variant="outline" onClick={onClose}>
            Close
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}

function CreateCampaignDialog({
  isLead,
  day,
  onClose,
}: {
  isLead: boolean;
  day: string;
  onClose: () => void;
}) {
  const client = useQueryClient();
  const [name, setName] = useState('');
  const [channel, setChannel] = useState<BulkChannel>('EMAIL');
  const [templateId, setTemplateId] = useState('');
  const [assetId, setAssetId] = useState('');
  const [branchChoice, setBranchChoice] = useState<string | null>(null);
  const [lifecycle, setLifecycle] = useState('ALL');
  const [temperature, setTemperature] = useState('ALL');
  const [age, setAge] = useState('');
  const [sendDay, setSendDay] = useState(day && day >= istDate() ? day : '');
  const [sendTime, setSendTime] = useState('10:00');
  const [error, setError] = useState<string | null>(null);

  // Only approved templates: a bulk send is never inside a 24-hour service window.
  const templates = useQuery({
    queryKey: customerDripTemplateOptionsKey,
    queryFn: ({ signal }) => fetchCustomerDripTemplateOptions(signal),
    staleTime: 300_000,
  });
  const assets = useQuery({
    queryKey: marketingAssetLibraryKey(1, '', ''),
    queryFn: () => fetchMarketingAssetLibrary({ page: 1, pageSize: 50, search: '', tag: '' }),
    staleTime: 300_000,
  });
  const options = useQuery({
    queryKey: ['marketing-desk', 'composer-options'],
    queryFn: ({ signal }) => fetchComposerOptions(signal),
    retry: retryRpcRead,
  });
  // "Every showroom" only for someone who sees every branch; otherwise one of theirs.
  const everyBranch = options.data?.all_branches ?? false;
  const branchId = branchChoice ?? (everyBranch ? 'ALL' : (options.data?.branches[0]?.id ?? 'ALL'));
  const setBranchId = setBranchChoice;
  const filter: BulkAudienceFilter = {};
  if (lifecycle !== 'ALL') filter.lifecycle_status = [lifecycle];
  if (temperature !== 'ALL') filter.temperature = [temperature];
  const days = Number(age);
  if (Number.isInteger(days) && days > 0) filter.created_within_days = days;
  const countKey = useDeferredValue(JSON.stringify([channel, branchId, filter]));
  const audience = useQuery({
    queryKey: ['bulk-campaign-workspace', 'audience', countKey],
    queryFn: ({ signal }) => {
      const [countChannel, countBranch, countFilter] = JSON.parse(countKey) as [
        string,
        string,
        BulkAudienceFilter,
      ];
      return countBulkAudience(
        {
          channel: countChannel,
          branchId: countBranch === 'ALL' ? null : countBranch,
          filter: countFilter,
        },
        signal,
      );
    },
    placeholderData: keepPreviousData,
    retry: retryRpcRead,
  });
  const create = useMutation({
    meta: { toast: false },
    mutationFn: createBulkCampaign,
    onSuccess: (result) => {
      toast.add({
        type: 'success',
        title: result.replayed
          ? 'Already created'
          : result.status === 'PENDING_APPROVAL'
            ? 'Sent to the Manager for approval'
            : 'Approved to send',
        description: `${whole(result.recipient_count)} people.`,
      });
      void client.invalidateQueries({ queryKey: ['bulk-campaign-workspace'] });
      void client.invalidateQueries({ queryKey: ['marketing-desk'] });
      onClose();
    },
    onError: (failure) => setError(getBulkCampaignErrorMessage(failure)),
  });
  const available = (templates.data ?? []).filter((option) => option.channel === channel);
  const people = audience.data?.people ?? null;
  const problems = [
    name.trim().length < 3 ? 'Give the send a name (3 letters or more).' : null,
    !templateId ? 'Pick an approved template.' : null,
    people === 0 ? 'Nobody matches this audience; widen it.' : null,
  ].filter((item): item is string => Boolean(item));
  const submitLabel = isLead ? (sendDay ? 'Schedule send' : 'Send now') : 'Send for approval';
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title="New bulk send"
      description={
        isLead
          ? 'One WhatsApp, email or SMS to many leads. Hot leads go first; leads marked Do not contact never get it.'
          : 'One WhatsApp, email or SMS to many leads. The Digital Marketing Manager approves it before anything is sent.'
      }
      size="lg"
      submitLabel={submitLabel}
      pending={create.isPending}
      submitDisabled={problems.length > 0}
      error={error}
      errorTitle="Not created"
      onSubmit={(event) => {
        event.preventDefault();
        setError(null);
        create.mutate({
          name: name.trim(),
          channel,
          templateId,
          templateVariables: {},
          assetId: assetId || null,
          branchId: branchId === 'ALL' ? null : branchId,
          audienceFilter: filter,
          scheduledFor: sendDay ? `${sendDay}T${sendTime || '10:00'}:00+05:30` : null,
        });
      }}
    >
      <FormDialogSection title="Message">
        <FormDialogField
          label="Name"
          required
          hint="For the calendar and reports; customers never see it."
        >
          <Input
            value={name}
            maxLength={180}
            placeholder="Year-end offer to hot leads"
            onChange={(event) => setName(event.target.value)}
            aria-label="Campaign name"
          />
        </FormDialogField>
        <FormDialogField label="Channel" required>
          <Select
            value={channel}
            onValueChange={(value) => {
              setChannel(value as BulkChannel);
              setTemplateId('');
            }}
          >
            <SelectTrigger className="w-full bg-white [&>span]:truncate" aria-label="Channel">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {bulkChannels.map((item) => (
                <SelectItem key={item} value={item}>
                  {channelLabels[item]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </FormDialogField>
        <FormDialogField
          label="Approved template"
          required
          hint={
            available.length
              ? undefined
              : `No approved ${channelLabels[channel]} template yet; ask your admin.`
          }
        >
          <Select value={templateId} onValueChange={(value) => setTemplateId(String(value))}>
            <SelectTrigger
              className="w-full bg-white [&>span]:truncate"
              aria-label="Approved template"
            >
              <SelectValue placeholder="Pick a template" />
            </SelectTrigger>
            <SelectContent>
              {available.map((option) => (
                <SelectItem key={option.id} value={option.id}>
                  {option.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </FormDialogField>
      </FormDialogSection>
      {channel !== 'SMS' ? (
        <FormDialogSection
          title="Picture"
          columns={1}
          description="Optional; sent with the message."
        >
          <AssetPicker
            assets={(assets.data?.records ?? []).map((asset) => ({
              id: asset.id,
              name: asset.name,
              object_file_id: asset.object_file_id,
              mime_type: asset.mime_type,
            }))}
            value={assetId}
            onChange={setAssetId}
          />
        </FormDialogSection>
      ) : null}
      <FormDialogSection title="Audience">
        <FormDialogField label="Showroom" required>
          <Select value={branchId} onValueChange={(value) => setBranchId(String(value))}>
            <SelectTrigger className="w-full bg-white [&>span]:truncate" aria-label="Showroom">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {everyBranch ? <SelectItem value="ALL">Every showroom</SelectItem> : null}
              {(options.data?.branches ?? []).map((branch) => (
                <SelectItem key={branch.id} value={branch.id}>
                  {branch.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </FormDialogField>
        <FormDialogField label="Temperature" required>
          <Select value={temperature} onValueChange={(value) => setTemperature(String(value))}>
            <SelectTrigger className="w-full bg-white [&>span]:truncate" aria-label="Temperature">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="ALL">Hot, warm and cold</SelectItem>
              {temperatureChoices.map((item) => (
                <SelectItem key={item} value={item}>
                  {item.charAt(0) + item.slice(1).toLowerCase()} only
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </FormDialogField>
        <FormDialogField label="Stage" required>
          <Select value={lifecycle} onValueChange={(value) => setLifecycle(String(value))}>
            <SelectTrigger className="w-full bg-white [&>span]:truncate" aria-label="Stage">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="ALL">Any stage</SelectItem>
              {lifecycleChoices.map((item) => (
                <SelectItem key={item} value={item}>
                  {item}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </FormDialogField>
        <FormDialogField label="Leads from the last (days)" optional>
          <Input
            type="number"
            min={1}
            max={3650}
            value={age}
            placeholder="Any time"
            onChange={(event) => setAge(event.target.value)}
            aria-label="Leads from the last (days)"
          />
        </FormDialogField>
        <p
          className="col-span-full rounded-lg border border-blue-200 bg-blue-50/70 px-3 py-2 text-sm text-blue-900"
          role="status"
          aria-live="polite"
        >
          {people === null
            ? 'Counting…'
            : `About ${whole(people)} people. Each customer once; never anyone marked Do not contact; no ${channel === 'EMAIL' ? 'email address' : 'phone number'}, no send.`}
        </p>
      </FormDialogSection>
      <FormDialogSection title="When">
        <FormDialogField label="Day" optional hint="Empty: as soon as it is approved.">
          <DatePickerInput
            value={sendDay}
            min={istDate()}
            onChange={setSendDay}
            aria-label="Send on"
          />
        </FormDialogField>
        <FormDialogField label="Time (India)" optional>
          <Input
            type="time"
            value={sendTime}
            disabled={!sendDay}
            onChange={(event) => setSendTime(event.target.value)}
            aria-label="Send time"
          />
        </FormDialogField>
      </FormDialogSection>
      {problems.length ? (
        <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2.5 text-xs text-amber-900">
          <p className="font-semibold">Before it can go out</p>
          <ul className="mt-1 list-disc space-y-0.5 pl-4">
            {problems.map((problem) => (
              <li key={problem}>{problem}</li>
            ))}
          </ul>
        </div>
      ) : null}
    </FormDialog>
  );
}
