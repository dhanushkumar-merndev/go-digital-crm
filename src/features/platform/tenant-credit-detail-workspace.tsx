'use client';

import { useQuery } from '@tanstack/react-query';
import {
  AlertTriangle,
  ArrowLeft,
  Building2,
  CalendarClock,
  Coins,
  Mail,
  Plus,
  Sparkles,
  TrendingDown,
} from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { EChart } from '@/components/charts/e-chart';
import { KpiGrid } from '@/components/shared/kpi-grid';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { ErrorState } from '@/components/shared/page-states';
import { SectionCard } from '@/components/shared/section-card';
import { StatusBadge } from '@/components/shared/status-badge';
import { DealershipDetailSkeleton } from '@/components/skeletons';
import { Button } from '@/components/ui/button';
import type { Metric } from '@/lib/domain';
import { CreditGrantDialog, CreditLedgerTable } from './credit-components';
import { OrganizationEmailPriceDialog } from './platform-email-price';
import { fetchTenantCreditDetail } from './platform-ai-usage-workspace-api';

const number = new Intl.NumberFormat('en-IN');
const dateFormat = new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium' });

/** One dealership's Credits wallet: balance, usage, the full ledger and its prices. */
export function TenantCreditDetailWorkspace({ organizationId }: { organizationId: string }) {
  const [granting, setGranting] = useState(false);
  const [pricing, setPricing] = useState(false);
  const query = useQuery({
    queryKey: ['platform-tenant-credit-detail', organizationId],
    queryFn: ({ signal }) => fetchTenantCreditDetail(organizationId, signal),
  });

  if (query.isPending) return <DealershipDetailSkeleton />;
  if (query.isError || !query.data)
    return (
      <PageShell>
        <ErrorState
          title="Credits are unavailable for this dealership"
          description="It may have been deleted, or you need to sign in again."
          onRetry={() => void query.refetch()}
          action={
            <Button asChild size="sm" variant="ghost">
              <Link href="/super-admin/credits-usage">Back to Credits &amp; Usage</Link>
            </Button>
          }
        />
      </PageShell>
    );

  const { organization, kpis, daily, features } = query.data;
  const low = kpis.balance < kpis.low_threshold;
  const metrics: Metric[] = [
    {
      label: 'Balance',
      value: number.format(kpis.balance),
      helper: low ? `Below ${number.format(kpis.low_threshold)}` : 'Credits available',
      icon: low ? AlertTriangle : Coins,
      tone: low ? 'warning' : 'success',
    },
    {
      label: 'Used today',
      value: number.format(kpis.used_today),
      helper: `${number.format(kpis.used_this_month)} this month`,
      icon: TrendingDown,
    },
    {
      label: 'Allocated, all time',
      value: number.format(kpis.allocated),
      helper: kpis.last_allocation_at
        ? `Last ${dateFormat.format(new Date(kpis.last_allocation_at))}`
        : 'Never allocated',
      icon: Sparkles,
    },
    {
      label: 'Used, all time',
      value: number.format(kpis.used),
      icon: Coins,
    },
    {
      label: 'Expiring in 30 days',
      value: number.format(kpis.expiring_30_days),
      helper: 'Unspent part is reversed',
      icon: CalendarClock,
      tone: kpis.expiring_30_days ? 'warning' : 'default',
    },
  ];

  return (
    <PageShell>
      <PageHeader
        title={`${organization.name} · Credits`}
        description={
          organization.plan
            ? `${organization.plan.name} plan${
                organization.plan.monthly_credit_allowance
                  ? ` · ${number.format(organization.plan.monthly_credit_allowance)} Credits a month included`
                  : ''
              }. 1 Credit = ₹1, for AI, platform email and live-tracking boost.`
            : 'No plan assigned. 1 Credit = ₹1, for AI, platform email and live-tracking boost.'
        }
        meta={<StatusBadge value={organization.status} />}
        actions={
          <div className="flex flex-wrap gap-2">
            <Button asChild variant="ghost">
              <Link href="/super-admin/credits-usage">
                <ArrowLeft className="size-4" />
                Credits &amp; Usage
              </Link>
            </Button>
            <Button asChild variant="outline">
              <Link href={`/super-admin/dealerships/${organization.id}`}>
                <Building2 className="size-4" />
                Dealership
              </Link>
            </Button>
            <Button variant="outline" onClick={() => setPricing(true)}>
              <Mail className="size-4" />
              Email price
            </Button>
            <Button onClick={() => setGranting(true)}>
              <Plus className="size-4" />
              Add / adjust
            </Button>
          </div>
        }
      />
      <KpiGrid metrics={metrics} />
      <div className="grid gap-5 xl:grid-cols-[minmax(0,1.4fr)_minmax(320px,0.6fr)]">
        <SectionCard title="Last 30 days" description="Credits used and added per day.">
          <EChart
            kind="line"
            data={daily.map((day) => ({ name: day.day, value: day.used, secondary: day.added }))}
            seriesNames={['Used', 'Added']}
            className="h-72"
          />
        </SectionCard>
        <SectionCard title="Usage by feature" description="Last 30 days.">
          {features.length ? (
            <EChart kind="donut" data={features} className="h-72" />
          ) : (
            <p className="py-16 text-center text-sm text-muted-foreground">
              No Credits used in the last 30 days.
            </p>
          )}
        </SectionCard>
      </div>
      <SectionCard
        title="Credit history"
        description="Every allocation, adjustment, use and expiry. Rows are never edited or deleted."
        flush
      >
        <CreditLedgerTable organizationId={organization.id} />
      </SectionCard>
      <p className="text-xs text-muted-foreground">
        Calling is billed from its own wallet on the voice server; set the calling price on the{' '}
        <Link
          className="text-blue-700 hover:underline"
          href={`/super-admin/dealerships/${organization.id}`}
        >
          dealership page
        </Link>
        .
      </p>
      {granting ? (
        <CreditGrantDialog
          organization={{ id: organization.id, name: organization.name, balance: kpis.balance }}
          onClose={() => setGranting(false)}
        />
      ) : null}
      {pricing ? (
        <OrganizationEmailPriceDialog
          organization={{ id: organization.id, name: organization.name }}
          onClose={() => setPricing(false)}
        />
      ) : null}
    </PageShell>
  );
}
