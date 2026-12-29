'use client';

import { CalendarClock, Clock3, IndianRupee, TrendingUp } from 'lucide-react';
import { KpiGrid } from '@/components/shared/kpi-grid';
import { formatCompactCurrency } from '@/lib/format';
import { useBillingOverview } from './billing-api';

/** What came in and what is still owed, on the dashboard. Hidden while no price is set. */
export function DashboardMoney() {
  const { data } = useBillingOverview();
  if (!data || data.counts.all === data.counts.not_set) return null;
  const href = '/super-admin/payments';
  return (
    <KpiGrid
      metrics={[
        {
          label: 'Received this month',
          value: formatCompactCurrency(data.received_this_month),
          helper: `${formatCompactCurrency(data.received_last_month)} last month`,
          icon: IndianRupee,
          tone: 'bg-emerald-50 text-emerald-600',
          href,
        },
        {
          label: 'Late',
          value: formatCompactCurrency(data.late),
          helper: `${data.counts.late} ${data.counts.late === 1 ? 'dealership' : 'dealerships'}`,
          icon: Clock3,
          tone: 'bg-rose-50 text-rose-600',
          href,
        },
        {
          label: 'Still to pay, not late',
          value: formatCompactCurrency(data.due),
          helper: `${data.counts.due} ${data.counts.due === 1 ? 'dealership' : 'dealerships'}`,
          icon: CalendarClock,
          tone: 'bg-amber-50 text-amber-600',
          href,
        },
        {
          label: 'Plans bring in each month',
          value: formatCompactCurrency(data.monthly_value),
          helper: 'See what is left on Profit',
          icon: TrendingUp,
          tone: 'bg-blue-50 text-blue-600',
          href: '/super-admin/profit',
        },
      ]}
    />
  );
}
