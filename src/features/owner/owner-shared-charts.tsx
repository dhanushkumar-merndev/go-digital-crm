'use client';

import { useMemo } from 'react';
import { EChart } from '@/components/charts/e-chart';
import { PipelineFunnel } from '@/components/charts/pipeline-funnel';
import { formatDayMonth, formatNumber } from '@/lib/format';
import type { OwnerOverview } from './owner-api';
import { ChartCard } from './owner-parts';

/** Follows the leads that came in during the period, so every step is part of the one before it. */
export function SameLeadsFunnel({
  funnel,
  className,
}: {
  funnel: OwnerOverview['funnel'];
  className?: string;
}) {
  const stages = [
    { name: 'Leads', value: funnel.leads },
    { name: 'Contacted', value: funnel.contacted },
    { name: 'With Sales', value: funnel.sales },
    { name: 'Test drive', value: funnel.test_drive },
    { name: 'Quotation', value: funnel.quotation },
    { name: 'Booking', value: funnel.booking },
    { name: 'Delivered', value: funnel.delivered },
  ];
  const drop = stages
    .slice(1, -1)
    .map((stage, index) => ({ from: stages[index]!, to: stage }))
    .filter(({ from }) => from.value > 0)
    .sort((a, b) => a.to.value / a.from.value - b.to.value / b.from.value)[0];
  return (
    <ChartCard
      title="Where leads stop"
      description="The leads of this period, followed to delivery"
      empty={!funnel.leads}
      emptyText="No leads came in during this period"
      className={className}
    >
      <PipelineFunnel
        stages={stages}
        valueLabel="Leads"
        chartClassName="h-[290px]"
        footer={
          drop && drop.to.value < drop.from.value ? (
            <>
              Biggest drop: {drop.from.name} to {drop.to.name},{' '}
              <b className="text-rose-600">
                {formatNumber(drop.from.value - drop.to.value)} of {formatNumber(drop.from.value)}
              </b>{' '}
              stopped.
            </>
          ) : undefined
        }
      />
    </ChartCard>
  );
}

export function DailyChart({
  daily,
  className,
}: {
  daily: OwnerOverview['daily'];
  className?: string;
}) {
  // A long period is read by week; ninety separate days are only noise.
  const points = useMemo(() => {
    const size = daily.length > 62 ? 7 : 1;
    const grouped: Array<{ name: string; value: number; secondary: number }> = [];
    for (let index = 0; index < daily.length; index += size) {
      const part = daily.slice(index, index + size);
      grouped.push({
        name: formatDayMonth(part[0]!.day),
        value: part.reduce((sum, row) => sum + row.leads, 0),
        secondary: part.reduce((sum, row) => sum + row.bookings, 0),
      });
    }
    return grouped;
  }, [daily]);
  return (
    <ChartCard
      title={`Leads and bookings by ${daily.length > 62 ? 'week' : 'day'}`}
      description="When customers came and when they booked"
      empty={!points.some((point) => point.value || point.secondary)}
      className={className}
    >
      <EChart kind="line" data={points} seriesNames={['Leads', 'Bookings']} className="h-[290px]" />
    </ChartCard>
  );
}
