'use client';

import { BadgeIndianRupee, HandCoins, PhoneCall, Sparkles } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { EChart } from '@/components/charts/e-chart';
import { KpiGrid } from '@/components/shared/kpi-grid';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { EmptyState } from '@/components/shared/page-states';
import { SectionCard } from '@/components/shared/section-card';
import { TablePagination } from '@/components/shared/table-pagination';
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
import type { PageSpec } from '@/lib/domain';
import { formatCompactCurrency, formatCurrency, formatNumber } from '@/lib/format';
import { cn } from '@/lib/utils';
import { monthLabel, usePlatformProfit } from './billing-api';
import { PlatformBody } from './platform-page-parts';

const periods = {
  '1': 'This month',
  '3': 'Last 3 months',
  '6': 'Last 6 months',
  '12': 'Last 12 months',
};

/** `/super-admin/profit`: what came in, what calls and email cost, and what is left. */
export function ProfitWorkspace({ spec }: { spec: PageSpec }) {
  const [months, setMonths] = useState('1');
  const [page, setPage] = useState(1);
  const query = usePlatformProfit(Number(months));
  return (
    <PageShell>
      <PageHeader
        spec={{ ...spec, primaryAction: undefined }}
        description="What each dealership pays you, what its calls and emails cost you, and what is left."
        actions={
          <Select
            value={months}
            onValueChange={(value) => {
              setMonths(value);
              setPage(1);
            }}
          >
            <SelectTrigger className="w-44" aria-label="Period">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {Object.entries(periods).map(([value, label]) => (
                <SelectItem key={value} value={value}>
                  {label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        }
      />
      <PlatformBody query={query} what="Profit" reference="GDM-PLATFORM-PROFIT">
        {(data) => {
          const income = data.totals.paid + data.totals.calling;
          const cost = data.totals.call_cost + data.totals.email_cost;
          // Best and worst together say more than a long tail of the middle.
          const ranked =
            data.rows.length > 12 ? [...data.rows.slice(0, 8), ...data.rows.slice(-4)] : data.rows;
          return (
            <>
              <KpiGrid
                metrics={[
                  {
                    label: 'Came in',
                    value: formatCompactCurrency(income),
                    helper: `Plans ${formatCompactCurrency(data.totals.paid)} · calls ${formatCompactCurrency(data.totals.calling)}`,
                    icon: BadgeIndianRupee,
                    tone: 'emerald',
                  },
                  {
                    label: 'Calls and emails cost you',
                    value: formatCompactCurrency(cost),
                    helper: `Calls ${exact(data.totals.call_cost)} · ${formatNumber(data.totals.emails)} emails ${exact(data.totals.email_cost)}`,
                    icon: PhoneCall,
                    tone: 'amber',
                  },
                  {
                    label: 'Left before AI cost',
                    value: formatCompactCurrency(data.totals.left),
                    helper: 'Came in, less calls and emails',
                    icon: HandCoins,
                    tone: data.totals.left < 0 ? 'rose' : 'blue',
                  },
                  {
                    label: 'AI cost',
                    value: 'Not known',
                    helper: `${formatNumber(data.totals.ai_credits)} Credits of AI were used`,
                    icon: Sparkles,
                    tone: 'violet',
                  },
                ]}
              />
              <div className="grid gap-4 xl:grid-cols-2">
                <SectionCard title="Month by month" description="The last 12 months.">
                  {data.trend.some((row) => row.income || row.cost) ? (
                    <EChart
                      kind="bar"
                      money
                      className="h-72"
                      seriesNames={['Came in', 'Calls and emails cost']}
                      colors={['#10b981', '#f59e0b']}
                      data={data.trend.map((row) => ({
                        name: monthLabel(row.month),
                        value: row.income,
                        secondary: row.cost,
                      }))}
                    />
                  ) : (
                    <EmptyState bare title="Nothing in the last 12 months" />
                  )}
                </SectionCard>
                <SectionCard
                  title="What is left, by dealership"
                  description="Green earns, red costs you more than it pays."
                >
                  {ranked.length ? (
                    <EChart
                      kind="bar"
                      horizontal
                      money
                      className="h-72"
                      seriesNames={['Left']}
                      data={ranked.map((row) => ({
                        name: row.name,
                        value: row.left,
                        color: row.left < 0 ? '#f43f5e' : '#10b981',
                      }))}
                    />
                  ) : (
                    <EmptyState bare title="Nothing in this period" />
                  )}
                </SectionCard>
              </div>
              <SectionCard title="Every dealership" flush>
                {data.rows.length ? (
                  <>
                    <div className="overflow-x-auto">
                      <Table>
                        <TableHeader>
                          <TableRow>
                            <TableHead>Dealership</TableHead>
                            <TableHead className="text-right">Plan payments</TableHead>
                            <TableHead className="text-right">Calls paid for</TableHead>
                            <TableHead className="text-right">Calls cost you</TableHead>
                            <TableHead className="text-right">Emails cost you</TableHead>
                            <TableHead className="text-right">AI cost</TableHead>
                            <TableHead className="text-right">Left before AI</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {data.rows.slice((page - 1) * 25, page * 25).map((row) => (
                            <TableRow key={row.organization_id}>
                              <TableCell>
                                <Link
                                  className="font-medium text-blue-700 hover:underline"
                                  href={`/super-admin/payments?dealership=${row.organization_id}`}
                                >
                                  {row.name}
                                </Link>
                              </TableCell>
                              <Money value={row.paid} />
                              <Money value={row.calling} />
                              <Money
                                value={row.call_cost}
                                note={
                                  row.calls_waiting
                                    ? `${formatNumber(row.calls_waiting)} not known yet`
                                    : undefined
                                }
                              />
                              <Money value={row.email_cost} />
                              <TableCell className="text-right text-xs text-muted-foreground">
                                {row.ai_credits ? (
                                  <>
                                    Not known
                                    <span className="block">
                                      {formatNumber(row.ai_credits)} Credits used
                                    </span>
                                  </>
                                ) : (
                                  '—'
                                )}
                              </TableCell>
                              <TableCell
                                className={cn(
                                  'text-right font-semibold tabular-nums',
                                  row.left < 0 ? 'text-rose-600' : 'text-emerald-700',
                                )}
                              >
                                {exact(row.left)}
                              </TableCell>
                            </TableRow>
                          ))}
                        </TableBody>
                      </Table>
                    </div>
                    <TablePagination
                      page={page}
                      pageSize={25}
                      total={data.rows.length}
                      onPageChange={setPage}
                    />
                  </>
                ) : (
                  <EmptyState
                    bare
                    title="Nothing in this period"
                    description="Record a payment in Payments, or choose a longer period."
                  />
                )}
              </SectionCard>
              <SectionCard title="What is counted">
                <ul className="list-disc space-y-1.5 pl-5 text-sm text-muted-foreground">
                  <li>
                    Plan payments are the ones you recorded. &ldquo;Calls paid for&rdquo; is what
                    was taken from the dealership&apos;s calling wallet, without GST.
                  </li>
                  <li>
                    AI providers do not tell us the cost of each use, and storage and phone number
                    rent are not recorded either. They are never shown as ₹0; take them off from
                    your provider bills.
                  </li>
                  <li>
                    Credits you sold separately are not counted unless you add a one-time bill for
                    them.
                  </li>
                  {data.own_cost > 0 ? (
                    <li>
                      Another {formatCurrency(data.own_cost)} of calls were your own tests, not a
                      dealership&apos;s.
                    </li>
                  ) : null}
                </ul>
              </SectionCard>
            </>
          );
        }}
      </PlatformBody>
    </PageShell>
  );
}

/** Costs are often paise, and ₹0 for five emails would be wrong. */
function exact(value: number) {
  return Math.abs(value) >= 100
    ? formatCurrency(value)
    : `${value < 0 ? '-' : ''}₹${Math.abs(value).toFixed(2)}`;
}

function Money({ value, note }: { value: number; note?: string }) {
  return (
    <TableCell className="text-right tabular-nums">
      {value ? exact(value) : note ? '' : '—'}
      {note ? <span className="block text-[11px] text-amber-700">{note}</span> : null}
    </TableCell>
  );
}
