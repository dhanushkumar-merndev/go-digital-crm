'use client';

import { useQuery } from '@tanstack/react-query';
import Link from 'next/link';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { ErrorState } from '@/components/shared/page-states';
import { SectionCard } from '@/components/shared/section-card';
import { Button } from '@/components/ui/button';
import { Progress } from '@/components/ui/progress';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import type { RoleKey } from '@/config/navigation/types';
import { formatCompactCurrency, formatNumber, formatPercent } from '@/lib/format';
import { AGGREGATE_REALTIME_MIN_INTERVAL_MS } from '@/lib/query/cache-policy';
import { useTenantRealtimeInvalidation } from '@/lib/realtime/use-realtime-invalidation';
import { cn } from '@/lib/utils';
import { AchievementCell } from './staff-target-workspace';
import { fetchTargetProgress, type TargetProgress } from './target-progress-api';

const resources = ['sales', 'work'] as const;

/** One query for every place that shows this month's targets. */
export function useTargetProgress() {
  const session = useWorkspaceSession();
  const queryKey = ['target-progress', ...workspaceQueryScope(session)];
  useTenantRealtimeInvalidation(
    session?.organizationId,
    resources.map((resource) => ({
      resource,
      queryKeys: [queryKey],
      minIntervalMs: AGGREGATE_REALTIME_MIN_INTERVAL_MS,
    })),
  );
  return useQuery({
    queryKey,
    queryFn: ({ signal }) => fetchTargetProgress(signal),
    staleTime: 60_000,
  });
}

/** Where each role reads or sets the targets behind the card. */
const targetPages: Partial<Record<RoleKey, string>> = {
  'sales-consultant': '/sales-consultant/performance',
  telecaller: '/telecaller/performance',
  'team-manager': '/team-manager/team-performance',
  'showroom-manager': '/showroom-manager/showroom-targets',
  'gm-sales': '/gm-sales/targets',
  'business-owner': '/business-owner/showroom-performance?view=targets',
};

const sources: Record<TargetProgress['level'], string> = {
  SELF: 'set by your Team Manager or Sales Manager',
  PEOPLE: "the sum of your consultants' targets",
  TEAMS: "the sum of your teams' targets",
  BRANCHES: "the sum of each showroom's targets",
};
const rowNames: Record<TargetProgress['level'], string> = {
  SELF: '',
  PEOPLE: 'Consultant',
  TEAMS: 'Team',
  BRANCHES: 'Showroom',
};

/**
 * This month against target, for the role that opens it: a consultant's own, a Team Manager's
 * consultants, a Sales Manager's teams, or every showroom for the GM and the Business Owner.
 */
export function TargetProgressCard({ role, className }: { role: RoleKey; className?: string }) {
  const query = useTargetProgress();
  const data = query.data;
  // The Business Owner's page has the month's ring and trend cards above this one.
  const owner = role === 'business-owner';
  return (
    <SectionCard
      title={
        owner
          ? 'Every showroom against target'
          : data?.level === 'SELF'
            ? 'My targets this month'
            : 'Targets this month'
      }
      description={
        data
          ? `Day ${data.day} of ${data.days} · ${sources[data.level]}`
          : 'Achieved against target, this month'
      }
      actionHref={targetPages[role]}
      actionLabel={data?.can_edit ? 'Set targets' : 'Targets'}
      className={cn('h-auto', className)}
      contentClassName="space-y-4"
    >
      {query.isPending ? (
        <Skeleton className="h-40 rounded-lg" />
      ) : query.isError || !data ? (
        <ErrorState
          className="border-0"
          title="Targets are unavailable"
          onRetry={() => void query.refetch()}
        />
      ) : data.kind === 'TELECALLER' ? (
        <Goal label="Leads given to Sales" cell={data.totals.ENQUIRY} data={data} />
      ) : (
        <>
          <div className={cn('grid gap-3 sm:grid-cols-3', owner && 'hidden')}>
            <Goal
              label="Bookings"
              cell={data.totals.BOOKING}
              data={data}
              value={data.booking_value}
            />
            <Goal
              label="Retailed"
              hint="Cars paid in full this month"
              cell={data.totals.RETAIL}
              data={data}
              value={data.retail_value}
            />
            <Goal label="Test drives done" cell={data.totals.TEST_DRIVE} data={data} />
          </div>
          {data.level === 'SELF' ? null : <Rows data={data} withTotal={owner} />}
          {data.planned ? (
            <p className="text-xs text-muted-foreground">
              A showroom where no consultant has a target yet shows the number your Client Admin
              planned for it.
            </p>
          ) : null}
          {data.can_edit && !data.totals.BOOKING?.target && targetPages[role] ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-slate-50 px-3 py-2">
              <p className="text-xs text-heading-soft">
                No booking target is set for this month. Your target is the sum of your
                consultants&apos; targets.
              </p>
              <Button asChild size="sm" variant="outline">
                <Link href={targetPages[role]}>Set targets</Link>
              </Button>
            </div>
          ) : null}
        </>
      )}
    </SectionCard>
  );
}

function Goal({
  label,
  hint,
  cell,
  data,
  value,
}: {
  label: string;
  hint?: string;
  cell: { target: number; actual: number } | undefined;
  data: TargetProgress;
  value?: number | null;
}) {
  const target = cell?.target ?? 0;
  const actual = cell?.actual ?? 0;
  const behind = Math.floor((target * data.day) / data.days) - actual;
  return (
    <div className="rounded-lg border border-slate-200/90 p-3">
      <div className="flex items-baseline justify-between gap-2">
        <p className="text-xs font-medium text-heading-soft" title={hint}>
          {label}
        </p>
        {value ? (
          <p className="text-xs font-semibold tabular-nums text-heading">
            {formatCompactCurrency(value)}
          </p>
        ) : null}
      </div>
      <p className="mt-1.5 text-2xl font-bold leading-none tabular-nums text-heading">
        {formatNumber(actual)}
        <span className="ml-1 text-xs font-medium text-muted-foreground">
          {target ? `of ${formatNumber(target)}` : 'no target set'}
        </span>
      </p>
      {target ? (
        <>
          <Progress
            value={Math.min(100, (actual / target) * 100)}
            className={cn('mt-3 h-1.5', actual >= target && '[&>div]:bg-emerald-500')}
            aria-label={`${label}: ${formatNumber(actual)} of ${formatNumber(target)}`}
          />
          <p className="mt-1.5 flex justify-between gap-2 text-[11px]">
            <span className="tabular-nums text-muted-foreground">
              {formatPercent((actual / target) * 100, 0)}
            </span>
            <span className={cn('font-medium', behind > 0 ? 'text-rose-600' : 'text-emerald-700')}>
              {actual >= target
                ? 'Target reached'
                : behind > 0
                  ? `${formatNumber(behind)} behind for today`
                  : 'On track for today'}
            </span>
          </p>
        </>
      ) : null}
    </div>
  );
}

function Rows({ data, withTotal }: { data: TargetProgress; withTotal: boolean }) {
  const money = data.booking_value !== null;
  const total = {
    id: 'total',
    name: 'All showrooms',
    detail: null,
    metrics: data.totals,
    booking_value: data.booking_value,
    retail_value: data.retail_value,
  };
  if (!data.rows.length)
    return (
      <p className="text-sm text-muted-foreground">
        No consultants yet. They appear once they are added to a team.
      </p>
    );
  return (
    <div className="overflow-x-auto rounded-lg border border-slate-200/90">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>{rowNames[data.level]}</TableHead>
            <TableHead>Bookings</TableHead>
            <TableHead>Retailed</TableHead>
            <TableHead>Test drives</TableHead>
            {money ? (
              <>
                <TableHead className="text-right">Booking value</TableHead>
                <TableHead className="text-right">Retailed value</TableHead>
              </>
            ) : null}
          </TableRow>
        </TableHeader>
        <TableBody>
          {[...data.rows, ...(withTotal ? [total] : [])].map((row) => (
            <TableRow
              key={row.id ?? 'others'}
              className={row.id === 'total' ? 'bg-slate-50 font-semibold' : undefined}
            >
              <TableCell>
                <span className="block font-medium text-heading">{row.name}</span>
                {row.detail ? (
                  <span className="block text-[11px] text-muted-foreground">{row.detail}</span>
                ) : null}
              </TableCell>
              {(['BOOKING', 'RETAIL', 'TEST_DRIVE'] as const).map((metric) => (
                <TableCell key={metric}>
                  <AchievementCell
                    actual={row.metrics[metric]?.actual ?? 0}
                    target={row.metrics[metric]?.target ?? 0}
                  />
                </TableCell>
              ))}
              {money ? (
                <>
                  <TableCell className="text-right tabular-nums">
                    {formatCompactCurrency(row.booking_value ?? 0)}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {formatCompactCurrency(row.retail_value ?? 0)}
                  </TableCell>
                </>
              ) : null}
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}
