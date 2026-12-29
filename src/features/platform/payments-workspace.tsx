'use client';

import { useQueryClient } from '@tanstack/react-query';
import { AlarmClock, BadgeIndianRupee, CalendarClock, Repeat, Search } from 'lucide-react';
import { usePathname, useSearchParams } from 'next/navigation';
import { useState } from 'react';
import { EChart } from '@/components/charts/e-chart';
import { KpiGrid } from '@/components/shared/kpi-grid';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { SectionCard } from '@/components/shared/section-card';
import { TablePagination } from '@/components/shared/table-pagination';
import { UnderlineTabs } from '@/components/shared/underline-tabs';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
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
import { useDebouncedValue } from '@/hooks/use-debounced-value';
import type { PageSpec } from '@/lib/domain';
import { formatCompactCurrency, formatCurrency, formatDate, formatNumber } from '@/lib/format';
import { replaceQueryString } from '@/lib/navigation/replace-query-string';
import {
  billingKey,
  billingStates,
  monthLabel,
  useBillingOverview,
  useBillingPage,
  type BillingOverview,
  type BillingState,
} from './billing-api';
import { BillingSheet } from './billing-sheet';
import { PlatformBody } from './platform-page-parts';

const stateText = {
  LATE: { label: 'Late', variant: 'destructive', color: '#f43f5e' },
  DUE: { label: 'To pay', variant: 'warning', color: '#f59e0b' },
  PAID: { label: 'Paid', variant: 'success', color: '#10b981' },
  TRIAL: { label: 'Free trial', variant: 'info', color: '#3b82f6' },
  NOT_SET: { label: 'No price set', variant: 'secondary', color: '#94a3b8' },
} as const;

/** `/super-admin/payments`: what every dealership pays, what came in and who is late. */
export function PaymentsWorkspace({ spec }: { spec: PageSpec }) {
  const client = useQueryClient();
  const pathname = usePathname();
  const params = useSearchParams();
  const asked = params.get('state') as BillingState | null;
  const [state, setState] = useState<BillingState>(
    asked && billingStates.includes(asked) ? asked : 'ALL',
  );
  const [openId, setOpenId] = useState<string | null>(params.get('dealership'));
  const overview = useBillingOverview();
  const show = (next: BillingState) => {
    setState(next);
    replaceQueryString(pathname, next === 'ALL' ? '' : `state=${next}`);
  };
  return (
    <PageShell>
      <PageHeader
        spec={{ ...spec, primaryAction: undefined }}
        description="What each dealership pays you. You record the payments; nobody is locked out when they are late."
      />
      <PlatformBody query={overview} what="Payments" reference="GDM-PLATFORM-PAYMENTS">
        {(data) => (
          <>
            <Numbers data={data} />
            <div className="grid gap-4 xl:grid-cols-12">
              <SectionCard
                className="xl:col-span-8"
                title="Money coming in"
                description="Received each month, next to what was billed for it."
              >
                {data.months.some((row) => row.received || row.billed) ? (
                  <EChart
                    kind="bar"
                    money
                    className="h-64"
                    seriesNames={['Received', 'Billed']}
                    colors={['#10b981', '#cbd5e1']}
                    data={data.months.map((row) => ({
                      name: monthLabel(row.month),
                      value: row.received,
                      secondary: row.billed,
                    }))}
                  />
                ) : (
                  <EmptyState
                    bare
                    title="No payments yet"
                    description="Set a price on a plan, then press a dealership below and choose its first bill date."
                  />
                )}
              </SectionCard>
              <SectionCard
                className="xl:col-span-4"
                title="Where everyone stands"
                description="Dealerships by payment."
              >
                <EChart
                  kind="donut"
                  className="h-64"
                  colors={(['PAID', 'DUE', 'LATE', 'TRIAL', 'NOT_SET'] as const).map(
                    (key) => stateText[key].color,
                  )}
                  data={[
                    { name: 'Paid', value: data.counts.paid },
                    { name: 'To pay', value: data.counts.due },
                    { name: 'Late', value: data.counts.late },
                    { name: 'Free trial', value: data.counts.trial },
                    { name: 'No price set', value: data.counts.not_set },
                  ]}
                />
              </SectionCard>
            </div>
            <div className="grid gap-4 xl:grid-cols-2">
              <LateList data={data} onOpen={setOpenId} />
              <SectionCard
                title="Money each month, by plan"
                description="A yearly price counts as one twelfth. Trials are left out."
              >
                {data.plans.some((plan) => plan.monthly_value) ? (
                  <EChart
                    kind="bar"
                    horizontal
                    money
                    className="h-56"
                    seriesNames={['Each month']}
                    data={data.plans.slice(0, 7).map((plan) => ({
                      name: `${plan.name} (${plan.dealerships})`,
                      value: plan.monthly_value,
                    }))}
                  />
                ) : (
                  <EmptyState bare title="No prices set yet" />
                )}
              </SectionCard>
            </div>
            <DealershipTable counts={data.counts} state={state} onState={show} onOpen={setOpenId} />
          </>
        )}
      </PlatformBody>
      <BillingSheet
        organizationId={openId}
        onClose={() => setOpenId(null)}
        onChanged={() => {
          void client.invalidateQueries({ queryKey: billingKey });
          void client.invalidateQueries({ queryKey: ['platform-alerts'] });
        }}
      />
    </PageShell>
  );
}

function Numbers({ data }: { data: BillingOverview }) {
  return (
    <KpiGrid
      metrics={[
        {
          label: 'Received this month',
          value: formatCompactCurrency(data.received_this_month),
          helper: `${formatCompactCurrency(data.received_last_month)} last month`,
          icon: BadgeIndianRupee,
          tone: 'emerald',
        },
        {
          label: 'Late',
          value: formatCompactCurrency(data.late),
          helper: `${formatNumber(data.counts.late)} ${data.counts.late === 1 ? 'dealership' : 'dealerships'}`,
          icon: AlarmClock,
          tone: 'rose',
        },
        {
          label: 'Still to pay, not late',
          value: formatCompactCurrency(data.due),
          helper: `${formatNumber(data.counts.due)} ${data.counts.due === 1 ? 'dealership' : 'dealerships'}`,
          icon: CalendarClock,
          tone: 'amber',
        },
        {
          label: 'Plans bring in each month',
          value: formatCompactCurrency(data.monthly_value),
          helper: 'From dealerships with a price',
          icon: Repeat,
          tone: 'blue',
        },
      ]}
    />
  );
}

function LateList({ data, onOpen }: { data: BillingOverview; onOpen: (id: string) => void }) {
  return (
    <SectionCard title="Who is late" description="Press one to record a payment." flush>
      {data.late_list.length ? (
        <ul className="divide-y">
          {data.late_list.map((row) => (
            <li key={row.organization_id}>
              <button
                type="button"
                onClick={() => onOpen(row.organization_id)}
                className="flex w-full items-center justify-between gap-3 px-4 py-2.5 text-left transition-colors hover:bg-muted/50"
              >
                <span className="min-w-0 truncate text-sm font-medium">{row.name}</span>
                <span className="flex shrink-0 items-center gap-2">
                  <Badge variant={row.days > 30 ? 'destructive' : 'warning'}>
                    {row.days} {row.days === 1 ? 'day' : 'days'}
                  </Badge>
                  <span className="text-sm font-semibold tabular-nums">
                    {formatCurrency(row.amount)}
                  </span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <EmptyState bare title="Nobody is late" />
      )}
    </SectionCard>
  );
}

function DealershipTable({
  counts,
  state,
  onState,
  onOpen,
}: {
  counts: BillingOverview['counts'];
  state: BillingState;
  onState: (state: BillingState) => void;
  onOpen: (id: string) => void;
}) {
  const [text, setText] = useState('');
  const [page, setPage] = useState(1);
  const search = useDebouncedValue(text.trim(), 300);
  const query = useBillingPage(search, state, page);
  return (
    <SectionCard title="All dealerships" flush>
      <div className="flex flex-wrap items-center gap-3 px-4 pt-3">
        <UnderlineTabs
          className="min-w-0 flex-1"
          ariaLabel="Payment state"
          value={state}
          onValueChange={(next) => {
            onState(next);
            setPage(1);
          }}
          tabs={[
            { value: 'ALL', label: 'All', count: counts.all },
            { value: 'LATE', label: 'Late', count: counts.late },
            { value: 'DUE', label: 'To pay', count: counts.due },
            { value: 'PAID', label: 'Paid', count: counts.paid },
            { value: 'TRIAL', label: 'Free trial', count: counts.trial },
            { value: 'NOT_SET', label: 'No price set', count: counts.not_set },
          ]}
        />
        <div className="relative w-full sm:w-64">
          <Search className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            className="pl-9"
            placeholder="Search dealership"
            value={text}
            maxLength={120}
            onChange={(event) => {
              setText(event.target.value);
              setPage(1);
            }}
          />
        </div>
      </div>
      {query.isPending ? (
        <Skeleton className="m-4 h-64" />
      ) : query.isError ? (
        <ErrorState
          className="m-4"
          title="The list could not be loaded"
          onRetry={() => void query.refetch()}
        />
      ) : query.data.rows.length ? (
        <>
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Dealership</TableHead>
                  <TableHead>Plan</TableHead>
                  <TableHead className="text-right">Price</TableHead>
                  <TableHead>Payment</TableHead>
                  <TableHead className="text-right">Left to pay</TableHead>
                  <TableHead>Next due</TableHead>
                  <TableHead>Last paid</TableHead>
                  <TableHead className="text-right">Paid so far</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {query.data.rows.map((row) => (
                  <TableRow
                    key={row.organization_id}
                    className="cursor-pointer"
                    onClick={() => onOpen(row.organization_id)}
                  >
                    <TableCell>
                      <Button
                        variant="link"
                        className="h-auto p-0 font-medium"
                        onClick={(event) => {
                          event.stopPropagation();
                          onOpen(row.organization_id);
                        }}
                      >
                        {row.name}
                      </Button>
                      {row.org_status === 'SUSPENDED' ? (
                        <p className="text-xs text-destructive">Suspended</p>
                      ) : null}
                    </TableCell>
                    <TableCell>
                      {row.plan_name ?? <span className="text-muted-foreground">No plan</span>}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {row.price === null || !row.cycle ? (
                        '—'
                      ) : (
                        <>
                          {formatCurrency(row.price)}
                          <span className="block text-[11px] text-muted-foreground">
                            {row.cycle === 'YEARLY' ? 'a year' : 'a month'}
                            {row.special ? ' · special' : ''}
                          </span>
                        </>
                      )}
                    </TableCell>
                    <TableCell>
                      <Badge variant={stateText[row.state].variant}>
                        {stateText[row.state].label}
                      </Badge>
                    </TableCell>
                    <TableCell className="text-right font-medium tabular-nums">
                      {row.owed ? formatCurrency(row.owed) : '—'}
                    </TableCell>
                    <TableCell>{row.next_due ? formatDate(row.next_due) : '—'}</TableCell>
                    <TableCell>{row.last_paid_on ? formatDate(row.last_paid_on) : '—'}</TableCell>
                    <TableCell className="text-right tabular-nums">
                      {row.paid_total ? formatCurrency(row.paid_total) : '—'}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
          <TablePagination
            page={page}
            pageSize={25}
            total={query.data.total}
            onPageChange={setPage}
          />
        </>
      ) : (
        <EmptyState bare title="No dealership here" />
      )}
    </SectionCard>
  );
}
