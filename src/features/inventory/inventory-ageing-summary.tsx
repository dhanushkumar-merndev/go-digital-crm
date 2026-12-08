'use client';

import { useQuery } from '@tanstack/react-query';
import { CalendarClock, Hourglass, IndianRupee, Warehouse } from 'lucide-react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { KpiGrid } from '@/components/shared/kpi-grid';
import { SectionCard } from '@/components/shared/section-card';
import { UnderlineTabs } from '@/components/shared/underline-tabs';
import { Badge } from '@/components/ui/badge';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { formatCompactCurrency } from '@/lib/format';
import { cn } from '@/lib/utils';
import { fetchAgeingSummary, type AgeingVariant } from './inventory-ageing-api';
import type { InventoryAgeFilter } from './inventory-query';

const bandTabs: Array<{
  value: InventoryAgeFilter;
  label: string;
  key?: '0-30' | '31-60' | '61-90' | '90+';
}> = [
  { value: 'all', label: 'All unsold' },
  { value: '0-30', label: '0–30 days', key: '0-30' },
  { value: '31-60', label: '31–60 days', key: '31-60' },
  { value: '61-90', label: '61–90 days', key: '61-90' },
  { value: '90-plus', label: 'Over 90 days', key: '90+' },
];

const actionCopy: Record<
  AgeingVariant['action'],
  { label: string; variant: 'success' | 'info' | 'destructive' | 'warning' | 'secondary' }
> = {
  ALLOCATE: { label: 'Allocate to a waiting booking', variant: 'success' },
  TRANSFER: { label: 'Transfer to a branch with demand', variant: 'info' },
  DISCOUNT: { label: 'Ask for a discount approval', variant: 'destructive' },
  PUSH_SALES: { label: 'Push to Sales', variant: 'warning' },
  NONE: { label: 'Normal', variant: 'secondary' },
};

/** Stock Ageing header: unsold-stock KPIs, age-band tabs and the per-variant "what to do" list. */
export function StockAgeingSummary({
  branchId,
  age,
  onAgeChange,
}: {
  branchId: string;
  age: InventoryAgeFilter;
  onAgeChange: (age: InventoryAgeFilter) => void;
}) {
  const session = useWorkspaceSession();
  const pathname = usePathname();
  const base = pathname.replace(/\/[^/]*$/, '');
  const summary = useQuery({
    queryKey: ['inventory-ageing-summary', ...workspaceQueryScope(session), branchId],
    queryFn: ({ signal }) => fetchAgeingSummary(branchId, signal),
    staleTime: 60_000,
  });
  if (summary.isPending) return <Skeleton className="h-64 rounded-xl" />;
  if (summary.isError || !summary.data) return null;
  const data = summary.data;
  const tied60 = data.band_values['61-90'] + data.band_values['90+'];
  return (
    <div className="space-y-5">
      <UnderlineTabs
        ariaLabel="Age bands"
        value={age}
        onValueChange={onAgeChange}
        tabs={bandTabs.map((tab) => ({
          value: tab.value,
          label: tab.label,
          count: tab.key ? data.bands[tab.key] : data.unsold_units,
        }))}
      />
      <KpiGrid
        metrics={[
          {
            label: 'Unsold cars',
            value: data.unsold_units.toLocaleString('en-IN'),
            helper: 'Free, reserved, on hold or on the way',
            icon: Warehouse,
            tone: 'bg-blue-50 text-blue-600',
          },
          {
            label: 'Value tied up',
            value: formatCompactCurrency(data.unsold_value),
            helper: 'At ex-showroom price',
            icon: IndianRupee,
            tone: 'bg-violet-50 text-violet-600',
          },
          {
            label: 'Average age',
            value: data.avg_age === null ? '—' : `${data.avg_age} days`,
            helper: 'Since received into stock',
            icon: CalendarClock,
            tone: 'bg-cyan-50 text-cyan-600',
          },
          {
            label: 'Over 60 days',
            value: String(data.bands['61-90'] + data.bands['90+']),
            helper: `${formatCompactCurrency(tied60)} tied up · ${data.bands['90+']} over 90`,
            icon: Hourglass,
            tone: 'bg-rose-50 text-rose-600',
          },
        ]}
      />

      <SectionCard
        title="By variant · what to do"
        description="Oldest stock first. The action uses waiting bookings here and in other branches, then age."
        flush
      >
        {data.variants.length === 0 ? (
          <p className="p-4 text-sm text-muted-foreground">No unsold stock.</p>
        ) : (
          <div className="max-h-80 overflow-y-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Variant</TableHead>
                  <TableHead className="text-right">Unsold</TableHead>
                  <TableHead className="text-right">Oldest</TableHead>
                  <TableHead className="text-right">Average</TableHead>
                  <TableHead className="text-right">Value</TableHead>
                  <TableHead className="text-right">Bookings waiting</TableHead>
                  <TableHead className="text-right">Open enquiries</TableHead>
                  <TableHead>Suggested action</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.variants.map((variant) => {
                  const action = actionCopy[variant.action];
                  const href =
                    variant.action === 'ALLOCATE'
                      ? `${base}/stock-allocation`
                      : variant.action === 'TRANSFER'
                        ? `${base}/stock-transfer`
                        : null;
                  return (
                    <TableRow key={variant.variant_id}>
                      <TableCell className="font-medium text-heading">{variant.vehicle}</TableCell>
                      <TableCell className="text-right tabular-nums">{variant.units}</TableCell>
                      <TableCell
                        className={cn(
                          'text-right tabular-nums',
                          variant.oldest_age > 90 && 'font-medium text-rose-700',
                          variant.oldest_age > 60 && variant.oldest_age <= 90 && 'text-orange-700',
                        )}
                      >
                        {variant.oldest_age}d
                      </TableCell>
                      <TableCell className="text-right tabular-nums">{variant.avg_age}d</TableCell>
                      <TableCell className="text-right tabular-nums">
                        {formatCompactCurrency(variant.value)}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {variant.waiting_here}
                        {variant.waiting_elsewhere ? (
                          <span className="block text-xs text-muted-foreground">
                            +{variant.waiting_elsewhere} elsewhere
                          </span>
                        ) : null}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {variant.open_enquiries}
                      </TableCell>
                      <TableCell>
                        {href ? (
                          <Link href={href}>
                            <Badge variant={action.variant}>{action.label}</Badge>
                          </Link>
                        ) : (
                          <Badge variant={action.variant}>{action.label}</Badge>
                        )}
                        {variant.action === 'TRANSFER' && variant.busiest_other_branch ? (
                          <span className="mt-1 block text-xs text-muted-foreground">
                            Most wanted at {variant.busiest_other_branch}
                          </span>
                        ) : null}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        )}
      </SectionCard>
    </div>
  );
}
