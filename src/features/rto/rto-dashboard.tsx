'use client';

import { keepPreviousData, useQuery } from '@tanstack/react-query';
import {
  BadgeCheck,
  CircleAlert,
  FileStack,
  FileWarning,
  Hand,
  Hourglass,
  IdCard,
  Inbox,
  Send,
  Wrench,
} from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { EChart } from '@/components/charts/e-chart';
import { PipelineFunnel } from '@/components/charts/pipeline-funnel';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { KpiGrid, kpiGridColumns } from '@/components/shared/kpi-grid';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { PerformanceDateRangeSelector } from '@/components/shared/performance-date-range-selector';
import { SectionCard } from '@/components/shared/section-card';
import { Badge } from '@/components/ui/badge';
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
import type { Metric, PageSpec } from '@/lib/domain';
import { formatDayMonth } from '@/lib/format';
import { performanceRangeLabel, type PerformanceDateRange } from '@/lib/performance-date-range';
import {
  DASHBOARD_QUERY_GC_TIME_MS,
  DASHBOARD_QUERY_STALE_TIME_MS,
} from '@/lib/query/cache-policy';
import { retryRpcRead } from '@/lib/supabase/read-rpc';
import { cn } from '@/lib/utils';
import {
  caseStatusLabels,
  caseStatusVariant,
  fetchRtoDashboard,
  rupees,
  type RtoCaseView,
} from './rto-api';
import { RtoCaseSheet } from './rto-case-sheet';
import { InfoItem, useInvalidateRto } from './rto-case-shared';

function monthToDate(): PerformanceDateRange {
  const now = new Date();
  const local = new Date(now.getTime() - now.getTimezoneOffset() * 60_000)
    .toISOString()
    .slice(0, 10);
  return { from: `${local.slice(0, 8)}01`, to: local };
}

export function RtoDashboard({ spec, role }: { spec: PageSpec; role: string }) {
  const router = useRouter();
  const session = useWorkspaceSession();
  const [range, setRange] = useState(monthToDate);
  const [branchId, setBranchId] = useState('');
  const [openCase, setOpenCase] = useState<string | null>(null);
  const [hoveredOffice, setHoveredOffice] = useState<number | null>(null);
  const invalidate = useInvalidateRto();
  const query = useQuery({
    queryKey: ['rto-dashboard', ...workspaceQueryScope(session), range.from, range.to, branchId],
    queryFn: ({ signal }) => fetchRtoDashboard({ ...range, branchId }, signal),
    staleTime: DASHBOARD_QUERY_STALE_TIME_MS,
    gcTime: DASHBOARD_QUERY_GC_TIME_MS,
    placeholderData: keepPreviousData,
    retry: retryRpcRead,
  });
  const cases = `/${role}/rto-cases`;
  const casesView = (view: RtoCaseView) => `${cases}?view=${view}`;
  const platesView = (view: string) => `/${role}/plates-rc?view=${view}`;
  const branches = query.data?.branches ?? [];
  const header = (
    <PageHeader
      spec={{ ...spec, primaryAction: undefined }}
      actions={
        <div className="flex flex-wrap items-center gap-2">
          {branches.length > 1 ? (
            <Select
              value={branchId || 'all'}
              onValueChange={(value) => setBranchId(value === 'all' ? '' : String(value))}
            >
              <SelectTrigger className="h-9 w-48 [&>span]:truncate" aria-label="Branch">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All my branches</SelectItem>
                {branches.map((branch) => (
                  <SelectItem key={branch.id} value={branch.id}>
                    {branch.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : null}
          <PerformanceDateRangeSelector value={range} onChange={setRange} />
        </div>
      }
    />
  );

  if (query.isPending)
    return (
      <PageShell>
        {header}
        <div className={cn('grid gap-2.5', kpiGridColumns(10), 'xl:grid-cols-5')}>
          {Array.from({ length: 10 }, (_, index) => (
            <Skeleton key={index} className="h-[118px] rounded-xl" />
          ))}
        </div>
        <Skeleton className="h-[360px] rounded-xl" />
      </PageShell>
    );
  if (query.isError || !query.data)
    return (
      <PageShell>
        {header}
        <ErrorState
          title="The RTO dashboard could not be loaded"
          description="Try again. If it keeps failing, your RTO permission or branch may have changed."
          reference="GDM-RTO-DASHBOARD"
          onRetry={() => void query.refetch()}
          retrying={query.isFetching}
        />
      </PageShell>
    );

  const data = query.data;
  const k = data.kpis;
  const label = performanceRangeLabel(range);
  const openCard: Metric = {
    label: data.is_lead ? 'Open cases' : 'My open cases',
    value: String(data.is_lead ? k.open : k.mine_open),
    helper: data.is_lead
      ? `${k.needs_action} need action now`
      : `${k.open} open in your branches · ${k.unassigned} not taken`,
    icon: Inbox,
    tone: 'bg-blue-50 text-blue-600',
    href: casesView(data.is_lead ? 'ALL' : 'MINE'),
  };
  const notTakenCard: Metric = {
    label: 'Not taken',
    value: String(k.unassigned),
    helper: 'Waiting for someone to take them',
    icon: Hand,
    tone: 'bg-slate-100 text-slate-600',
    href: casesView('UNASSIGNED'),
  };
  const workCards: Metric[] = [
    {
      label: 'Papers to collect',
      value: String(k.documents),
      helper: 'Documents, tax or office still missing',
      icon: FileStack,
      tone: 'bg-amber-50 text-amber-600',
      href: casesView('DOCUMENTS'),
    },
    {
      label: 'Ready to submit',
      value: String(k.ready),
      helper: 'Everything in: apply on Vahan',
      icon: Send,
      tone: 'bg-indigo-50 text-indigo-600',
      href: casesView('READY'),
    },
    {
      label: 'On Vahan',
      value: String(k.on_vahan),
      helper:
        k.on_vahan_late > 0
          ? `${k.on_vahan_late} waiting too long · ${k.queries} queries`
          : `${k.queries} queries raised`,
      icon: Hourglass,
      tone: k.on_vahan_late > 0 ? 'bg-rose-50 text-rose-600' : 'bg-sky-50 text-sky-600',
      href: casesView(k.queries > 0 ? 'QUERY' : 'VAHAN'),
    },
    {
      label: 'Due before delivery',
      value: String(k.due_before_delivery),
      helper: 'No number or valid temporary registration, delivery close',
      icon: CircleAlert,
      tone: k.due_before_delivery > 0 ? 'bg-rose-50 text-rose-600' : 'bg-slate-100 text-slate-600',
      href: casesView('ATTENTION'),
    },
    {
      label: 'Registered',
      value: String(k.registered_count),
      helper: `Numbers allotted ${label}${k.avg_days_to_number !== null ? ` · ${k.avg_days_to_number} days from booking` : ''}`,
      icon: BadgeCheck,
      tone: 'bg-emerald-50 text-emerald-600',
      href: casesView('REGISTERED'),
    },
    {
      label: 'Plates to fit',
      value: String(k.plates_to_fit),
      helper: `${k.fitment_to_upload} fitments to upload on Vahan`,
      icon: Wrench,
      tone: 'bg-violet-50 text-violet-600',
      href: platesView('PLATE_FIT'),
    },
    {
      label: 'RC to hand over',
      value: String(k.rc_to_hand),
      helper: 'RC cards at the showroom',
      icon: IdCard,
      tone: 'bg-teal-50 text-teal-600',
      href: platesView('RC_HAND'),
    },
    {
      label: 'Temporary expiring',
      value: String(k.tr_expiring),
      helper: `${k.temporary} on temporary registration`,
      icon: FileWarning,
      tone: k.tr_expiring > 0 ? 'bg-rose-50 text-rose-600' : 'bg-slate-100 text-slate-600',
      href: casesView('TEMPORARY'),
    },
  ];
  const metrics: Metric[] = [openCard, notTakenCard, ...workCards];

  const funnelEmpty = data.funnel.every((stage) => stage.value === 0);
  const dailyQuiet = data.daily.every(
    (row) => row.opened === 0 && row.submitted === 0 && row.registered === 0,
  );
  const offices = data.offices.slice(0, 8);
  const officeShown = hoveredOffice === null ? null : (offices[hoveredOffice] ?? null);
  const stages = Object.entries(data.status_counts)
    .filter(([status, value]) => value > 0 && status in caseStatusLabels)
    .map(([status, value]) => ({
      name: caseStatusLabels[status as keyof typeof caseStatusLabels],
      value,
    }));

  return (
    <PageShell>
      {header}
      <KpiGrid metrics={metrics} className="xl:grid-cols-5" />

      <div className="grid gap-4 xl:grid-cols-12">
        <SectionCard
          title="Needs action now"
          description="Oldest delivery dates first"
          className="min-w-0 xl:col-span-7"
          actionHref={casesView('ATTENTION')}
          actionLabel="See all"
          flush
        >
          {data.attention.length === 0 ? (
            <EmptyState
              bare
              title="Nothing needs action"
              description="Every open case is moving."
            />
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Case</TableHead>
                    <TableHead>Why</TableHead>
                    <TableHead>Stage</TableHead>
                    <TableHead>Delivery</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data.attention.map((row) => (
                    <TableRow
                      key={row.id}
                      className="cursor-pointer hover:bg-slate-50/80"
                      onClick={() => setOpenCase(row.id)}
                    >
                      <TableCell>
                        <span className="block font-medium text-heading">{row.case_number}</span>
                        <span className="block text-[11px] text-muted-foreground">
                          {row.customer_name} · {row.assigned_user_name ?? 'not taken'}
                        </span>
                      </TableCell>
                      <TableCell className="max-w-56 text-xs text-rose-700">{row.reason}</TableCell>
                      <TableCell>
                        <Badge
                          variant={caseStatusVariant[row.status]}
                          className="rounded px-2 py-0 text-[11px]"
                        >
                          {caseStatusLabels[row.status]}
                        </Badge>
                      </TableCell>
                      <TableCell className="whitespace-nowrap text-xs">
                        {row.expected_delivery_date
                          ? formatDayMonth(row.expected_delivery_date)
                          : '—'}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </SectionCard>
        <div className="flex flex-col gap-4 min-w-0 xl:col-span-5">
          <SectionCard
            title="Submitted and registered by day"
            description={label}
            className="flex-1"
          >
            {dailyQuiet ? (
              <EmptyState bare title="Nothing submitted or registered in this period" />
            ) : (
              <EChart
                kind="line"
                data={data.daily.map((row) => ({
                  name: formatDayMonth(row.day),
                  value: row.submitted,
                  secondary: row.registered,
                }))}
                seriesNames={['Submitted', 'Registered']}
                className="h-[195px]"
              />
            )}
          </SectionCard>
          <SectionCard
            title="Where open cases are"
            description="Every open case now"
            className="flex-1"
          >
            {stages.length === 0 ? (
              <EmptyState bare title="No open RTO cases" />
            ) : (
              <EChart kind="donut" data={stages} className="h-[195px]" />
            )}
          </SectionCard>
        </div>
      </div>

      <div className="grid gap-4 xl:grid-cols-12">
        <SectionCard
          title="Registration funnel"
          description={`Cases opened ${label}`}
          className="min-w-0 xl:col-span-6"
        >
          {funnelEmpty ? (
            <EmptyState bare title="No RTO cases opened in this period" />
          ) : (
            <PipelineFunnel
              stages={data.funnel.map((stage) => {
                const hrefMap: Record<string, string> = {
                  Bookings: casesView('ALL'),
                  'Papers complete': casesView('READY'),
                  'On Vahan': casesView('VAHAN'),
                  Registered: casesView('REGISTERED'),
                  'Plate fitted': platesView('PLATE_FIT'),
                  'RC handed over': casesView('COMPLETED'),
                };
                return {
                  name: stage.stage,
                  value: stage.value,
                  href: hrefMap[stage.stage],
                };
              })}
              valueLabel="Cases"
              chartClassName="h-[260px]"
            />
          )}
        </SectionCard>
        <SectionCard
          title="Registrations by RTO office"
          description={`Numbers allotted ${label}`}
          className="min-w-0 xl:col-span-6"
          actionHref={`/${role}/rto-offices`}
          actionLabel="RTO offices"
        >
          {offices.length === 0 ? (
            <EmptyState bare title="No numbers allotted in this period" />
          ) : (
            <>
              <EChart
                kind="bar"
                data={offices.map((row) => ({ name: row.office, value: row.registered }))}
                series={[{ name: 'Registered', values: offices.map((row) => row.registered) }]}
                colors={['#0d9488']}
                onHoverIndex={setHoveredOffice}
                className="h-[260px]"
              />
              <p className="mt-2 text-center text-xs text-muted-foreground">
                {officeShown
                  ? `${officeShown.office}: ${officeShown.registered} registered${officeShown.avg_days !== null ? ` · ${officeShown.avg_days} days on Vahan on average` : ''}`
                  : k.avg_days_on_vahan !== null
                    ? `${k.avg_days_on_vahan} days on Vahan on average · point at a bar for its office`
                    : 'Point at a bar for its office'}
              </p>
            </>
          )}
        </SectionCard>
      </div>

      {data.team || data.money ? (
        <div className="grid gap-4 xl:grid-cols-12">
          {data.team ? (
            <SectionCard
              title="Team load"
              description={`Open cases per RTO person · registered ${label}`}
              className={data.money ? 'min-w-0 xl:col-span-8' : 'min-w-0 xl:col-span-12'}
              flush
            >
              {data.team.length === 0 ? (
                <EmptyState bare title="No RTO people in your branches" />
              ) : (
                <div className="overflow-x-auto">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Person</TableHead>
                        <TableHead className="text-right">Open</TableHead>
                        <TableHead className="text-right">Need action</TableHead>
                        <TableHead className="text-right">Registered</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {data.team.map((person) => (
                        <TableRow
                          key={person.user_id}
                          className="cursor-pointer hover:bg-slate-50/80"
                          onClick={() =>
                            router.push(`${casesView('ALL')}&person=${person.user_id}`)
                          }
                        >
                          <TableCell className="font-medium text-heading">
                            <Link
                              href={`${casesView('ALL')}&person=${person.user_id}`}
                              className="hover:underline"
                              onClick={(event) => event.stopPropagation()}
                            >
                              {person.name ?? 'Unknown'}
                            </Link>
                          </TableCell>
                          <TableCell className="text-right tabular-nums">{person.open}</TableCell>
                          <TableCell
                            className={cn(
                              'text-right tabular-nums',
                              person.needs_action > 0 && 'text-rose-700',
                            )}
                          >
                            {person.needs_action}
                          </TableCell>
                          <TableCell className="text-right tabular-nums">
                            {person.registered}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              )}
            </SectionCard>
          ) : null}
          {data.money ? (
            <SectionCard
              title="Collected vs paid"
              description={`Cases with road tax paid ${label} · RTO Manager only`}
              className={data.team ? 'min-w-0 xl:col-span-4' : 'min-w-0 xl:col-span-12'}
            >
              <div className="space-y-4">
                <div className="grid grid-cols-2 gap-4">
                  <InfoItem label="Collected on quotations">
                    {rupees(data.money.collected)}
                  </InfoItem>
                  <InfoItem label="Paid to the RTO">{rupees(data.money.paid)}</InfoItem>
                  <InfoItem label="Difference">
                    <span
                      className={cn(
                        'tabular-nums',
                        data.money.difference < 0 ? 'text-rose-700' : 'text-emerald-700',
                      )}
                    >
                      {rupees(data.money.difference)}
                    </span>
                  </InfoItem>
                  <InfoItem label="Paid more than collected">
                    {data.money.short_cases} of {data.money.cases}
                  </InfoItem>
                </div>
                {data.money.collected > 0 ? (
                  <div className="space-y-1.5 border-t border-slate-100 pt-3">
                    <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                      <span>Paid vs quotation RTO collection</span>
                      <span className="font-medium tabular-nums text-heading">
                        {Math.round((data.money.paid / data.money.collected) * 100)}%
                      </span>
                    </div>
                    <Progress
                      className="h-2 bg-slate-100"
                      value={Math.min(
                        Math.round((data.money.paid / data.money.collected) * 100),
                        100,
                      )}
                    />
                  </div>
                ) : null}
              </div>
            </SectionCard>
          ) : null}
        </div>
      ) : null}
      <RtoCaseSheet caseId={openCase} onClose={() => setOpenCase(null)} onChanged={invalidate} />
    </PageShell>
  );
}
