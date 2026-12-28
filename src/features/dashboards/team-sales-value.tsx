'use client';

import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { toast } from '@/components/ui/toast';
import { z } from 'zod';
import { EChart } from '@/components/charts/e-chart';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { ErrorState } from '@/components/shared/page-states';
import { SectionCard } from '@/components/shared/section-card';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { cn } from '@/lib/utils';
import { formatCompactCurrency, formatNumber, formatPercent } from '@/lib/format';
import type { PerformanceDateRange } from '@/lib/performance-date-range';
import {
  AGGREGATE_REALTIME_MIN_INTERVAL_MS,
  DASHBOARD_QUERY_GC_TIME_MS,
  DASHBOARD_QUERY_STALE_TIME_MS,
} from '@/lib/query/cache-policy';
import { useTenantRealtimeInvalidation } from '@/lib/realtime/use-realtime-invalidation';
import { createClient } from '@/lib/supabase/client';

const amounts = {
  cars: z.coerce.number(),
  total: z.coerce.number(),
  /** Insurance, RTO and other charges: collected from the customer and passed on. */
  charges: z.coerce.number(),
  own_sale: z.coerce.number(),
  addons: z.coerce.number(),
  discount: z.coerce.number(),
  /** Null when it may not be seen, or when no car has a purchase cost recorded. */
  profit: z.coerce.number().nullable(),
  profit_cars: z.coerce.number(),
};
const salesValueSchema = z.object({
  ...amounts,
  sees_profit: z.boolean(),
  /** Only the GM gets this. */
  setting: z
    .object({
      managers_see_profit: z.boolean(),
      version: z.coerce.number(),
      can_change: z.boolean(),
    })
    .nullable(),
  people: z.array(z.object({ ...amounts, user_id: z.uuid(), full_name: z.string() })),
});

const saleName: [string] = ['Sold'];
const saleColors = ['#2563eb'];
const profitName: [string] = ['Car profit'];

/** What each person sold, from the final quotation of the cars they booked, and the profit on the car. */
export function TeamSalesValue({
  range,
  branchId = null,
}: {
  range: PerformanceDateRange;
  /** Null: every team the person may see. */
  branchId?: string | null;
}) {
  const session = useWorkspaceSession();
  const key = ['team-sales-value', ...workspaceQueryScope(session)];
  const query = useQuery({
    queryKey: [...key, range.from, range.to, branchId],
    queryFn: async ({ signal }) => {
      const { data, error } = await createClient()
        .rpc('get_team_sales_value', {
          target_from: range.from,
          target_to: range.to,
          target_branch_id: branchId,
        })
        .abortSignal(signal);
      if (error) throw error;
      return salesValueSchema.parse(data);
    },
    staleTime: DASHBOARD_QUERY_STALE_TIME_MS,
    gcTime: DASHBOARD_QUERY_GC_TIME_MS,
    placeholderData: keepPreviousData,
  });
  useTenantRealtimeInvalidation(session?.organizationId, [
    { resource: 'sales', queryKeys: [key], minIntervalMs: AGGREGATE_REALTIME_MIN_INTERVAL_MS },
  ]);
  const data = query.data;
  const bars = useMemo(
    () =>
      data?.people.slice(0, 10).map((row) => ({ name: row.full_name, value: row.own_sale })) ?? [],
    [data],
  );
  const profitBars = useMemo(
    () =>
      data?.people
        .filter((row) => row.profit !== null)
        .sort((a, b) => (b.profit ?? 0) - (a.profit ?? 0))
        .slice(0, 10)
        .map((row) => ({ name: row.full_name, value: row.profit ?? 0, color: '#10b981' })) ?? [],
    [data],
  );
  const facts = data
    ? [
        ['Sold', formatCompactCurrency(data.own_sale), 'Car and add-ons, after discount'],
        [
          'Average per car',
          data.cars ? formatCompactCurrency(data.own_sale / data.cars) : '—',
          `${formatNumber(data.cars)} ${data.cars === 1 ? 'car' : 'cars'} booked`,
        ],
        ['Discount given', formatCompactCurrency(data.discount), discountShare(data)],
        [
          'Insurance, RTO, other',
          formatCompactCurrency(data.charges),
          'Passed on, not counted as sold',
        ],
        ...(data.sees_profit
          ? [
              [
                'Car profit',
                data.profit === null ? '—' : formatCompactCurrency(data.profit),
                knownCost(data),
              ],
            ]
          : []),
      ]
    : [];

  return (
    <SectionCard
      title="What each person sold"
      description="From the final quotation of every car booked in the period"
      action={data?.setting ? <ProfitSwitch setting={data.setting} queryKey={key} /> : undefined}
    >
      {query.isPending ? (
        <Skeleton className="h-64 w-full" />
      ) : query.isError || !data ? (
        <ErrorState
          className="border-0"
          title="Sales value is unavailable"
          onRetry={() => void query.refetch()}
        />
      ) : !data.cars ? (
        <p className="py-6 text-center text-sm text-muted-foreground">
          No car was booked in this period. Choose a longer period above.
        </p>
      ) : (
        <div className="space-y-4">
          <dl
            className={cn(
              'grid grid-cols-2 gap-3',
              data.sees_profit
                ? 'lg:grid-cols-5 max-lg:[&>*:last-child]:col-span-2'
                : 'lg:grid-cols-4',
            )}
          >
            {facts.map(([label, value, note]) => (
              <div key={label} className="rounded-lg border bg-white p-3">
                <dt className="text-[11px] font-semibold text-heading-soft">{label}</dt>
                <dd className="mt-1.5 text-xl font-bold tabular-nums text-heading">{value}</dd>
                <dd className="mt-0.5 text-[11px] text-muted-foreground">{note}</dd>
              </div>
            ))}
          </dl>
          <div className={cn('grid gap-5', profitBars.length > 0 && 'xl:grid-cols-2')}>
            <PersonBars title="Sold" rows={bars} names={saleName} colors={saleColors} />
            {profitBars.length ? (
              <PersonBars
                title="Car profit"
                rows={profitBars}
                names={profitName}
                colors={saleColors}
              />
            ) : null}
          </div>
          {data.sees_profit ? (
            <p className="text-xs text-muted-foreground">
              Car profit is the car&apos;s price after discount, less what the dealership paid for
              it. Only cars with a purchase cost in Inventory are counted. Add-ons, payouts and
              expenses are not in it.
            </p>
          ) : null}
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Person</TableHead>
                  <TableHead className="text-right">Cars</TableHead>
                  <TableHead className="text-right">Sold</TableHead>
                  <TableHead className="text-right">Average per car</TableHead>
                  <TableHead className="text-right">Add-ons</TableHead>
                  <TableHead className="text-right">Discount given</TableHead>
                  {data.sees_profit ? (
                    <TableHead className="text-right">Car profit</TableHead>
                  ) : null}
                  <TableHead className="text-right">Final quotation total</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.people.map((row) => (
                  <TableRow key={row.user_id}>
                    <TableCell className="font-medium">{row.full_name}</TableCell>
                    <TableCell className="text-right tabular-nums">
                      {formatNumber(row.cars)}
                    </TableCell>
                    <TableCell className="text-right font-semibold tabular-nums">
                      {formatCompactCurrency(row.own_sale)}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {formatCompactCurrency(row.own_sale / row.cars)}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {formatCompactCurrency(row.addons)}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {formatCompactCurrency(row.discount)}
                      <span className="block text-[11px] text-muted-foreground">
                        {discountShare(row)}
                      </span>
                    </TableCell>
                    {data.sees_profit ? (
                      <TableCell className="text-right tabular-nums">
                        {row.profit === null ? '—' : formatCompactCurrency(row.profit)}
                        <span className="block text-[11px] text-muted-foreground">
                          {knownCost(row)}
                        </span>
                      </TableCell>
                    ) : null}
                    <TableCell className="text-right tabular-nums">
                      {formatCompactCurrency(row.total)}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </div>
      )}
    </SectionCard>
  );
}

/** Discount against the price before it. */
function discountShare(row: { own_sale: number; discount: number }) {
  const before = row.own_sale + row.discount;
  return before > 0 ? `${formatPercent((row.discount * 100) / before)} of the price` : '—';
}

/** How many cars the profit figure stands on. */
function knownCost(row: { cars: number; profit_cars: number }) {
  return row.profit_cars
    ? `Cost known for ${formatNumber(row.profit_cars)} of ${formatNumber(row.cars)} cars`
    : 'No purchase cost recorded';
}

function PersonBars({
  title,
  rows,
  names,
  colors,
}: {
  title: string;
  rows: Array<{ name: string; value: number; color?: string }>;
  names: [string];
  colors: string[];
}) {
  return (
    <div className="min-w-0">
      <p className="text-xs font-semibold text-heading">{title}</p>
      <div style={{ height: 40 + rows.length * 34 }}>
        <EChart
          kind="bar"
          horizontal
          money
          data={rows}
          seriesNames={names}
          colors={colors}
          className="h-full"
        />
      </div>
    </div>
  );
}

/** The GM's switch: do Team and Sales Managers see profit? */
function ProfitSwitch({
  setting,
  queryKey,
}: {
  setting: { managers_see_profit: boolean; version: number; can_change: boolean };
  queryKey: readonly unknown[];
}) {
  const client = useQueryClient();
  const [wanted, setWanted] = useState<boolean | null>(null);
  const save = useMutation({
    mutationFn: async (next: boolean) => {
      const { error } = await createClient().rpc('save_sales_profit_setting', {
        target_managers_see: next,
        target_expected_version: setting.version,
      });
      if (error) throw error;
      return next;
    },
    onSuccess: (next) =>
      toast.add({
        type: 'success',
        title: next
          ? 'Team and Sales Managers can see car profit.'
          : 'Car profit is hidden from Team and Sales Managers.',
      }),
    onError: (error) =>
      toast.add({
        type: 'error',
        title: error.message.includes('VERSION_CONFLICT')
          ? 'Someone changed this just now. The latest setting is shown.'
          : 'The setting was not saved. Please try again.',
      }),
    onSettled: async () => {
      await client.invalidateQueries({ queryKey });
      setWanted(null);
    },
  });
  return (
    <label
      className="flex items-center gap-2 text-xs font-medium text-heading-soft"
      title={setting.can_change ? undefined : 'Only a GM of all branches can change this'}
    >
      Managers can see profit
      <Switch
        checked={wanted ?? setting.managers_see_profit}
        disabled={!setting.can_change || save.isPending}
        aria-label="Team and Sales Managers can see car profit"
        onCheckedChange={(next) => {
          setWanted(next);
          save.mutate(next);
        }}
      />
    </label>
  );
}
