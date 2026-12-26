'use client';

import { useQuery } from '@tanstack/react-query';
import { CalendarClock, IndianRupee, PhoneCall, WalletCards } from 'lucide-react';
import { z } from 'zod';
import { EChart } from '@/components/charts/e-chart';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { KpiGrid } from '@/components/shared/kpi-grid';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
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
import type { PageSpec } from '@/lib/domain';
import { createClient } from '@/lib/supabase/client';
import { inr } from './use-voice';

const money = z.coerce.number();
const count = z.coerce.number().int().nonnegative();

const spendSchema = z.discriminatedUnion('enabled', [
  z.object({ enabled: z.literal(false) }),
  z.object({
    enabled: z.literal(true),
    month: z.string(),
    account: z.object({
      mode: z.string(),
      balance: money,
      credit_limit: money.nullable(),
      low: z.boolean(),
    }),
    this_month: z.object({
      total: money,
      calls: money,
      charged_calls: count,
      billed_minutes: money,
      number_rental: money,
      numbers: count,
      gst: money,
      credited: money,
    }),
    by_type: z.array(
      z.object({ kind: z.string(), label: z.string(), billed_minutes: money, amount: money }),
    ),
    by_number: z.array(
      z.object({
        number: z.string().nullable(),
        label: z.string().nullable(),
        calls: count,
        amount: money,
      }),
    ),
    by_agent: z.array(z.object({ agent: z.string(), calls: count, amount: money })),
    trend: z.array(z.object({ month: z.string(), calls: money, number_rental: money })),
  }),
]);

type CallingSpend = z.infer<typeof spendSchema>;

async function fetchCallingSpend(signal?: AbortSignal): Promise<CallingSpend> {
  const request = createClient().rpc('get_calling_spend', { target_months: 6 });
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return spendSchema.parse(data);
}

const monthLabel = (month: string) =>
  new Date(`${month}-01T00:00:00`).toLocaleDateString('en-IN', {
    month: 'short',
    year: 'numeric',
  });

/**
 * What calling costs the dealership and where it went: AI agent calls, web calling by staff,
 * the IVR menu and number rent, GST included. Read only, dealership-wide (there is one calling
 * wallet per dealership). Business Owner, GM Sales and Sales Manager.
 */
export function CallingSpendPanel() {
  const session = useWorkspaceSession();
  const query = useQuery({
    queryKey: ['calling-spend', ...workspaceQueryScope(session)],
    queryFn: ({ signal }) => fetchCallingSpend(signal),
    staleTime: 60_000,
  });

  if (query.isPending)
    return (
      <div className="space-y-4">
        <Skeleton className="h-24" />
        <Skeleton className="h-72" />
      </div>
    );
  if (query.isError)
    return (
      <ErrorState
        title="Calling cost could not be loaded"
        reference="GDM-CALLING-SPEND"
        onRetry={() => void query.refetch()}
        retrying={query.isFetching}
      />
    );
  if (!query.data.enabled)
    return (
      <EmptyState
        title="Calling is not set up for this dealership"
        description="Costs appear here once Go Digital turns on calling for your dealership."
      />
    );

  const {
    account,
    this_month: month,
    by_type: byType,
    by_number: byNumber,
    by_agent: byAgent,
  } = query.data;
  const trend = query.data.trend;
  const spentByType = byType.filter((row) => row.amount > 0);

  return (
    <div className="space-y-5">
      <KpiGrid
        metrics={[
          {
            label: `Spent in ${monthLabel(query.data.month)}`,
            value: inr(month.total),
            helper: 'Calls and number rent, GST included',
            icon: IndianRupee,
            tone: 'bg-blue-50 text-blue-600',
          },
          {
            label: 'Calls charged',
            value: month.charged_calls.toLocaleString('en-IN'),
            helper: `${month.billed_minutes.toLocaleString('en-IN')} billed minutes`,
            icon: PhoneCall,
            tone: 'bg-cyan-50 text-cyan-600',
          },
          {
            label: 'Number rent',
            value: inr(month.number_rental),
            helper: `${month.numbers} number${month.numbers === 1 ? '' : 's'} this month`,
            icon: CalendarClock,
            tone: 'bg-violet-50 text-violet-600',
          },
          {
            label: account.mode === 'prepaid' ? 'Calling balance' : 'Balance owed',
            value: inr(account.balance),
            helper: account.low ? 'Balance is low' : 'Current balance',
            icon: WalletCards,
            tone: account.low ? 'bg-amber-50 text-amber-600' : 'bg-emerald-50 text-emerald-600',
          },
        ]}
      />

      <div className="grid gap-4 xl:grid-cols-12">
        <SectionCard
          title="Where it went"
          description="This month's call spend by type, GST included"
          className="min-w-0 xl:col-span-5"
        >
          {spentByType.length ? (
            <EChart
              kind="donut"
              data={spentByType.map((row) => ({ name: row.label, value: row.amount }))}
              className="h-[260px]"
            />
          ) : (
            <EmptyState bare title="No charged calls this month" />
          )}
        </SectionCard>
        <SectionCard
          title="Monthly spend"
          description="Calls and number rent, last six months"
          className="min-w-0 xl:col-span-7"
        >
          <EChart
            kind="bar"
            stacked
            data={trend.map((row) => ({ name: monthLabel(row.month), value: row.calls }))}
            series={[
              { name: 'Calls', values: trend.map((row) => row.calls) },
              { name: 'Number rent', values: trend.map((row) => row.number_rental) },
            ]}
            className="h-[260px]"
          />
        </SectionCard>
      </div>

      <SectionCard title="By call type" description="This month, GST included" flush>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Type</TableHead>
              <TableHead className="text-right">Billed minutes</TableHead>
              <TableHead className="text-right">Spend</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {byType.map((row) => (
              <TableRow key={row.kind}>
                <TableCell className="font-medium">{row.label}</TableCell>
                <TableCell className="text-right tabular-nums">
                  {row.billed_minutes.toLocaleString('en-IN')}
                </TableCell>
                <TableCell className="text-right tabular-nums">{inr(row.amount)}</TableCell>
              </TableRow>
            ))}
            <TableRow>
              <TableCell className="font-medium">Number rent</TableCell>
              <TableCell className="text-right tabular-nums">—</TableCell>
              <TableCell className="text-right tabular-nums">{inr(month.number_rental)}</TableCell>
            </TableRow>
            <TableRow>
              <TableCell className="font-semibold">Total</TableCell>
              <TableCell className="text-right tabular-nums">
                {month.billed_minutes.toLocaleString('en-IN')}
              </TableCell>
              <TableCell className="text-right font-semibold tabular-nums">
                {inr(month.total)}
              </TableCell>
            </TableRow>
          </TableBody>
        </Table>
        <p className="border-t px-4 py-3 text-xs text-muted-foreground">
          GST in call charges: {inr(month.gst)}
          {month.credited > 0 ? ` · Added to balance this month: ${inr(month.credited)}` : ''}
        </p>
      </SectionCard>

      <div className="grid gap-4 xl:grid-cols-2">
        <SectionCard title="By phone number" description="This month's call spend per line" flush>
          {byNumber.length ? (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Number</TableHead>
                  <TableHead className="text-right">Calls</TableHead>
                  <TableHead className="text-right">Spend</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {byNumber.map((row) => (
                  <TableRow key={row.number ?? 'none'}>
                    <TableCell>
                      <div className="font-medium tabular-nums">{row.number ?? 'Unknown line'}</div>
                      {row.label ? (
                        <div className="text-xs text-muted-foreground">{row.label}</div>
                      ) : null}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">{row.calls}</TableCell>
                    <TableCell className="text-right tabular-nums">{inr(row.amount)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          ) : (
            <EmptyState bare title="No calls this month" />
          )}
        </SectionCard>
        <SectionCard title="By AI agent" description="This month's AI call spend per agent" flush>
          {byAgent.length ? (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Agent</TableHead>
                  <TableHead className="text-right">Calls</TableHead>
                  <TableHead className="text-right">Spend</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {byAgent.map((row) => (
                  <TableRow key={row.agent}>
                    <TableCell className="font-medium">{row.agent}</TableCell>
                    <TableCell className="text-right tabular-nums">{row.calls}</TableCell>
                    <TableCell className="text-right tabular-nums">{inr(row.amount)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          ) : (
            <EmptyState bare title="No AI agent calls this month" />
          )}
        </SectionCard>
      </div>
    </div>
  );
}

/** GM Sales and Sales Manager: the calling cost page. */
export function CallingSpendWorkspace({ spec }: { spec: PageSpec }) {
  return (
    <PageShell>
      <PageHeader
        spec={spec}
        description="What calling costs the dealership and where it went, GST included. Covers the whole dealership."
      />
      <CallingSpendPanel />
    </PageShell>
  );
}
