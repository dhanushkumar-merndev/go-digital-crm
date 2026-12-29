'use client';

import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { z } from 'zod';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { PerformanceDateRangeSelector } from '@/components/shared/performance-date-range-selector';
import { SectionCard } from '@/components/shared/section-card';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { formatCompactCurrency, formatNumber, formatPercent } from '@/lib/format';
import {
  performanceRangeForLastDays,
  performanceRangeLabel,
  type PerformanceDateRange,
} from '@/lib/performance-date-range';
import { retryRpcRead } from '@/lib/supabase/read-rpc';
import { createClient } from '@/lib/supabase/client';
import { cn } from '@/lib/utils';

// Are the leads Meta gives us being used (owner review 2026-12-29)? Leads only: no catalogue and no
// stock. It reads the CRM's own records and sends nothing back to Meta.

const count = z.coerce.number();
const rowSchema = z.object({
  name: z.string().nullable(),
  leads: count,
  waiting: count,
  waiting_long: count,
  contacted: count,
  with_sales: count,
  booked: count,
  won: count,
  lost: count,
  booked_value: count.nullable(),
  won_value: count.nullable(),
});
type Row = z.infer<typeof rowSchema>;
const resultSchema = z.object({
  totals: rowSchema,
  campaigns: z.array(rowSchema),
  branches: z.array(rowSchema),
});

async function fetchMetaLeadResults(
  range: PerformanceDateRange,
  branchId: string | null,
  signal?: AbortSignal,
) {
  const request = createClient().rpc('get_meta_lead_results', {
    target_from: range.from,
    target_to: range.to,
    target_branch_id: branchId,
  });
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return resultSchema.parse(data);
}

const steps = [
  ['won', 'Won: car paid in full', 'bg-emerald-500'],
  ['booked', 'Booked', 'bg-blue-600'],
  ['with_sales', 'With Sales', 'bg-indigo-400'],
  ['contacted', 'Contacted', 'bg-cyan-500'],
  ['lost', 'Lost', 'bg-slate-300'],
  ['waiting', 'Nobody contacted yet', 'bg-rose-500'],
] as const;

/** The server reads at most 400 days at a time. */
function clamp(range: PerformanceDateRange): PerformanceDateRange {
  const earliest = new Date(new Date(`${range.to}T00:00:00Z`).getTime() - 364 * 86_400_000)
    .toISOString()
    .slice(0, 10);
  return { from: range.from < earliest ? earliest : range.from, to: range.to };
}

export function MetaLeadResults({
  range: given,
  branchId = null,
}: {
  /** The page's own dates; without them the card has its own picker. */
  range?: PerformanceDateRange;
  branchId?: string | null;
}) {
  const session = useWorkspaceSession();
  const [own, setOwn] = useState(() => performanceRangeForLastDays(90));
  const range = clamp(given ?? own);
  const query = useQuery({
    queryKey: [
      'marketing-desk',
      'meta-lead-results',
      ...workspaceQueryScope(session),
      range.from,
      range.to,
      branchId,
    ],
    queryFn: ({ signal }) => fetchMetaLeadResults(range, branchId, signal),
    placeholderData: keepPreviousData,
    retry: retryRpcRead,
  });
  return (
    <SectionCard
      title="Meta leads: are they used?"
      description={`Leads Facebook and Instagram gave us, and where they are now · ${performanceRangeLabel(range)}`}
      action={given ? undefined : <PerformanceDateRangeSelector value={own} onChange={setOwn} />}
      className="h-auto"
    >
      {query.isPending ? (
        <Skeleton className="h-56 rounded-lg" />
      ) : query.isError || !query.data ? (
        <ErrorState
          className="border-0"
          title="Meta leads could not be loaded"
          onRetry={() => void query.refetch()}
          retrying={query.isFetching}
        />
      ) : query.data.totals.leads === 0 ? (
        <EmptyState
          bare
          title="No lead from Meta in this period"
          description="Only leads that Meta itself sent are counted, not ones typed in by hand."
        />
      ) : (
        <Results totals={query.data.totals} campaigns={query.data.campaigns} />
      )}
    </SectionCard>
  );
}

function Results({ totals, campaigns }: { totals: Row; campaigns: Row[] }) {
  const share = (value: number) => (value / totals.leads) * 100;
  const used = totals.leads - totals.waiting;
  const money = totals.won_value !== null;
  return (
    <div className="grid gap-5 xl:grid-cols-12">
      <div className="space-y-4 xl:col-span-4">
        <div>
          <p className="text-3xl font-bold tabular-nums text-heading">
            {formatPercent(share(used), 0)}
            <span className="ml-1.5 text-xs font-medium text-muted-foreground">
              used: {formatNumber(used)} of {formatNumber(totals.leads)} leads
            </span>
          </p>
          <div
            className="mt-3 flex h-2.5 overflow-hidden rounded-full bg-slate-100"
            role="img"
            aria-label={steps.map(([key, label]) => `${label}: ${totals[key]}`).join(', ')}
          >
            {steps.map(([key, , color]) => (
              <span key={key} className={color} style={{ width: `${share(totals[key])}%` }} />
            ))}
          </div>
        </div>
        <ul className="space-y-2">
          {steps.map(([key, label, color]) => (
            <li key={key} className="flex items-center gap-2 text-xs">
              <span className={cn('size-2.5 shrink-0 rounded-full', color)} />
              <span className="text-heading-soft">{label}</span>
              <span className="ml-auto font-semibold tabular-nums text-heading">
                {formatNumber(totals[key])}
              </span>
              <span className="w-12 text-right tabular-nums text-muted-foreground">
                {formatPercent(share(totals[key]), 1)}
              </span>
            </li>
          ))}
        </ul>
        {money ? (
          <p className="text-xs text-heading-soft">
            Cars won: <b className="text-heading">{formatCompactCurrency(totals.won_value ?? 0)}</b>
            {' · '}booked so far:{' '}
            <b className="text-heading">{formatCompactCurrency(totals.booked_value ?? 0)}</b>
          </p>
        ) : null}
        {totals.waiting_long ? (
          <p className="rounded-lg bg-rose-50 px-3 py-2 text-xs font-medium text-rose-700">
            {formatNumber(totals.waiting_long)} leads have waited more than 24 hours for a first
            call.
          </p>
        ) : null}
      </div>
      <div className="overflow-x-auto rounded-lg border border-slate-200/90 xl:col-span-8">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Campaign</TableHead>
              <TableHead className="text-right">Leads</TableHead>
              <TableHead className="text-right">Not contacted</TableHead>
              <TableHead className="text-right">With Sales</TableHead>
              <TableHead className="text-right">Booked</TableHead>
              <TableHead className="text-right">Won</TableHead>
              <TableHead className="text-right">Lost</TableHead>
              {money ? <TableHead className="text-right">Value won</TableHead> : null}
            </TableRow>
          </TableHeader>
          <TableBody>
            {campaigns.map((row) => (
              <TableRow key={row.name}>
                <TableCell className="max-w-64 truncate font-medium" title={row.name ?? undefined}>
                  {row.name}
                </TableCell>
                <TableCell className="text-right tabular-nums">{formatNumber(row.leads)}</TableCell>
                <TableCell
                  className={cn(
                    'text-right tabular-nums',
                    row.waiting_long > 0 && 'font-semibold text-rose-700',
                  )}
                >
                  {formatNumber(row.waiting)}
                </TableCell>
                <TableCell className="text-right tabular-nums">
                  {formatNumber(row.with_sales)}
                </TableCell>
                <TableCell className="text-right tabular-nums">
                  {formatNumber(row.booked)}
                </TableCell>
                <TableCell className="text-right font-semibold tabular-nums text-emerald-700">
                  {formatNumber(row.won)}
                </TableCell>
                <TableCell className="text-right tabular-nums">{formatNumber(row.lost)}</TableCell>
                {money ? (
                  <TableCell className="text-right tabular-nums">
                    {row.won_value ? formatCompactCurrency(row.won_value) : '—'}
                  </TableCell>
                ) : null}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </div>
  );
}
