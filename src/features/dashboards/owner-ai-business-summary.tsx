'use client';

import type { PageSpec } from '@/lib/domain';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useMemo, useState, type ReactNode } from 'react';
import { UnderlineTabs } from '@/components/shared/underline-tabs';
import { useQuery } from '@tanstack/react-query';
import {
  CalendarClock,
  CheckCircle2,
  CircleAlert,
  FileText,
  Search,
  WalletCards,
  X,
} from 'lucide-react';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { EChart } from '@/components/charts/e-chart';
import { KpiGrid } from '@/components/shared/kpi-grid';
import { SectionCard } from '@/components/shared/section-card';
import { OwnerAiBusinessSummarySkeleton } from '@/components/skeletons';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { OwnerBillsCard } from '@/features/platform/owner-bills-card';
import { PlanUsageCard } from '@/features/platform/plan-usage-card';
import { fetchOwnerAiBusinessSummary } from './owner-ai-business-summary-api';
import { PlatformEmailUsageCard } from './platform-email-usage-card';

function formatDay(value: string) {
  return new Intl.DateTimeFormat('en-IN', {
    day: '2-digit',
    month: 'short',
    timeZone: 'Asia/Kolkata',
  }).format(new Date(value));
}

/** Ledger feature keys are stored as codes; show them as words. */
const featureNames: Record<string, string> = {
  TRANSCRIPTION: 'Calls written out',
  CALL_SUMMARY: 'Call summaries',
  FIELD_EXTRACTION: 'Details found in calls',
  FIELD_AUTO_FILL: 'Empty fields filled',
  BUSINESS_SUMMARY: 'Summaries and Ask AI',
  AI_IMAGE: 'AI images',
  VEHICLE_COMPARISON: 'Car comparisons',
  REVIEW_REPHRASE: 'Review wording help',
  COMMENT_REPLY: 'Comment replies',
  AI_AUTO_CALL: 'AI calls',
  AI_CAPTION: 'Post captions',
  PLATFORM_EMAIL: 'Customer email',
  TRACKING_BOOST: 'Live test drive tracking',
  OTHER: 'Other',
};
function featureLabel(key: string) {
  if (featureNames[key]) return featureNames[key];
  const words = key.replace(/[_-]+/g, ' ').toLowerCase().trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function formatDate(value: string) {
  return new Intl.DateTimeFormat('en-IN', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Asia/Kolkata',
  }).format(new Date(value));
}

/** How long the balance lasts at the present pace. */
function lasts(balance: number, used: number, days: number) {
  if (balance <= 0) return 'Finished';
  if (!used) return 'No use yet';
  const left = Math.floor(balance / (used / days));
  if (left > 365) return 'Over a year';
  return `${left} ${left === 1 ? 'day' : 'days'}`;
}

/**
 * The Business Owner has two pages over this data, so they split it: SUMMARY is
 * what AI produced, CREDITS is what it cost. Client Admin has one page (FULL).
 */
export type OwnerAiView = 'FULL' | 'SUMMARY' | 'CREDITS';

export function OwnerAiBusinessSummaryWorkspace({
  spec,
  heading,
  view = 'FULL',
  embedded = false,
}: {
  spec: PageSpec;
  heading?: string;
  view?: OwnerAiView;
  embedded?: boolean;
}) {
  const session = useWorkspaceSession();
  const role = usePathname().split('/')[1];
  const [days, setDays] = useState<7 | 30 | 90>(30);
  const [search, setSearch] = useState('');
  const query = useQuery({
    queryKey: ['owner-ai-business-summary', ...workspaceQueryScope(session), days],
    queryFn: ({ signal }) => fetchOwnerAiBusinessSummary(days, signal),
    staleTime: 60_000,
  });

  const filteredSummaries = useMemo(() => {
    const rows = query.data?.recent_summaries ?? [];
    const term = search.trim().toLowerCase();
    if (!term) return rows;
    return rows.filter((item) => {
      const text = [
        item.summary,
        item.call?.customer ?? '',
        item.call?.branch ?? '',
        item.call?.staff ?? '',
      ]
        .join(' ')
        .toLowerCase();
      return text.includes(term);
    });
  }, [query.data?.recent_summaries, search]);

  if (query.isPending) return <OwnerAiBusinessSummarySkeleton />;
  if (query.isError || !query.data) {
    const errorNode = (
      <ErrorState
        title="AI activity is unavailable"
        description="This view requires organization-wide AI-credit viewing access."
        onRetry={() => void query.refetch()}
        retrying={query.isFetching}
      />
    );
    if (embedded) return errorNode;
    return (
      <PageShell>
        <PageHeader spec={{ ...spec, primaryAction: undefined }} title={heading ?? spec.title} />
        {errorNode}
      </PageShell>
    );
  }

  const { kpis } = query.data;
  const showCredits = view !== 'SUMMARY';
  const showOutput = view !== 'CREDITS';
  const metrics = [
    ...(showCredits
      ? [
          {
            label: 'Credits used',
            value: kpis.credits_used.toLocaleString('en-IN'),
            helper: `Last ${days} days`,
            icon: WalletCards,
            tone: 'bg-violet-50 text-violet-600',
          },
          {
            label: 'Credits remaining',
            value: kpis.credits_remaining.toLocaleString('en-IN'),
            helper: '1 Credit is ₹1',
            icon: WalletCards,
            tone: 'bg-emerald-50 text-emerald-600',
          },
          {
            label: 'Will last',
            value: lasts(kpis.credits_remaining, kpis.credits_used, days),
            helper: `If you keep using ${(kpis.credits_used / days).toLocaleString('en-IN', { maximumFractionDigits: 1 })} a day`,
            icon: CalendarClock,
            tone: 'bg-blue-50 text-blue-600',
          },
        ]
      : []),
    ...(showOutput
      ? [
          {
            label: 'Call summaries',
            value: kpis.summaries_generated.toLocaleString('en-IN'),
            helper: `Last ${days} days`,
            icon: FileText,
            tone: 'bg-blue-50 text-blue-600',
          },
          {
            label: 'Details found in calls',
            value: kpis.extractions_completed.toLocaleString('en-IN'),
            helper: 'Calls where AI found lead details',
            icon: CheckCircle2,
            tone: 'bg-cyan-50 text-cyan-600',
          },
          {
            label: 'Waiting for a check',
            value: kpis.reviews_pending.toLocaleString('en-IN'),
            helper: 'AI suggestions staff have not checked',
            icon: CircleAlert,
            tone: 'bg-amber-50 text-amber-600',
          },
        ]
      : []),
  ];

  const title = heading ?? spec.title;
  const description =
    view === 'CREDITS'
      ? 'What your Credits were spent on and how long they will last. Go Digital adds Credits.'
      : view === 'SUMMARY'
        ? 'What AI wrote from your customer calls.'
        : 'Credits consumption and recorded call-processing activity. Credit allocations remain platform Super Admin only.';

  const periodControl = (
    <Select value={String(days)} onValueChange={(value) => setDays(Number(value) as 7 | 30 | 90)}>
      <SelectTrigger className="w-36" aria-label="Timeframe">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="7">Last 7 days</SelectItem>
        <SelectItem value="30">Last 30 days</SelectItem>
        <SelectItem value="90">Last 90 days</SelectItem>
      </SelectContent>
    </Select>
  );

  const body = (
    <>
      {embedded ? (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-sm text-muted-foreground">{description}</p>
          {periodControl}
        </div>
      ) : (
        <PageHeader
          spec={{ ...spec, primaryAction: undefined }}
          title={title}
          description={description}
          actions={periodControl}
        />
      )}
      <KpiGrid metrics={metrics} />
      {view === 'CREDITS' ? (
        <>
          <PlanUsageCard />
          <OwnerBillsCard />
        </>
      ) : null}
      {showCredits ? <PlatformEmailUsageCard /> : null}
      {showCredits ? (
        <div className="grid gap-4 xl:grid-cols-12">
          <SectionCard
            title="Credit usage over time"
            description="Credits used each day. Refunds are taken off."
            className="min-w-0 xl:col-span-7"
          >
            <EChart
              kind="line"
              data={query.data.daily_usage.map((point) => ({
                name: formatDay(point.date),
                value: point.credits_used,
              }))}
              seriesNames={['Credits used', '']}
            />
          </SectionCard>
          <SectionCard
            title="What used them"
            description="Credits by what they were spent on."
            className="min-w-0 xl:col-span-5"
          >
            <EChart
              kind="donut"
              data={query.data.feature_usage.map((feature) => ({
                ...feature,
                name: featureLabel(feature.name),
              }))}
            />
          </SectionCard>
        </div>
      ) : null}
      {showOutput ? (
        <SectionCard
          title="Recent AI call summaries"
          description="The latest calls AI wrote up. Press a customer name to open their Customer 360."
          flush
          action={
            query.data.recent_summaries.length ? (
              <div className="relative w-56 max-w-full">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  placeholder="Filter customer, branch…"
                  className="h-8 pl-8 pr-7 text-xs"
                  aria-label="Filter recent AI call summaries"
                />
                {search ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="absolute right-1 top-1/2 size-6 -translate-y-1/2 text-muted-foreground"
                    onClick={() => setSearch('')}
                    aria-label="Clear summary search"
                  >
                    <X className="size-3.5" />
                  </Button>
                ) : null}
              </div>
            ) : undefined
          }
          contentClassName="divide-y divide-slate-100"
        >
          {filteredSummaries.length ? (
            filteredSummaries.map((summary) => (
              <article
                key={summary.id}
                className="px-4 py-3.5 transition-colors hover:bg-slate-50/50"
              >
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <div className="min-w-0">
                    {summary.call?.customer_id ? (
                      <Link
                        href={`/${role}/customers/${summary.call.customer_id}`}
                        className="text-sm font-semibold text-heading hover:text-blue-700 hover:underline"
                      >
                        {summary.call.customer ?? 'Customer'}
                      </Link>
                    ) : (
                      <p className="text-sm font-semibold text-heading">
                        {summary.call?.customer ?? 'Caller not linked to a customer'}
                      </p>
                    )}
                    {summary.call?.branch || summary.call?.staff ? (
                      <p className="mt-0.5 text-xs text-muted-foreground">
                        {[summary.call?.branch, summary.call?.staff].filter(Boolean).join(' · ')}
                      </p>
                    ) : null}
                  </div>
                  <span className="text-xs tabular-nums text-muted-foreground">
                    {formatDate(summary.created_at)}
                  </span>
                </div>
                <p className="mt-2 whitespace-pre-wrap text-sm leading-6 text-heading-soft">
                  {summary.summary}
                </p>
              </article>
            ))
          ) : (
            <div className="p-6">
              <EmptyState
                bare
                title={
                  query.data.recent_summaries.length
                    ? 'No call summaries match this search'
                    : 'No AI call summaries yet'
                }
                description={
                  query.data.recent_summaries.length
                    ? 'Clear the filter to see all recorded AI call summaries.'
                    : 'No AI call summaries have been recorded in this organization yet.'
                }
                action={
                  search ? (
                    <Button variant="outline" size="sm" onClick={() => setSearch('')}>
                      Clear filter
                    </Button>
                  ) : undefined
                }
              />
            </div>
          )}
        </SectionCard>
      ) : null}
    </>
  );

  return embedded ? <div className="space-y-5">{body}</div> : <PageShell>{body}</PageShell>;
}

/** Unified Business Owner Credits & Usage screen combining AI/email credits and calling spend. */
export function CreditsUsageWorkspace({
  spec,
  callingSpend,
}: {
  spec: PageSpec;
  callingSpend?: ReactNode;
}) {
  const [tab, setTab] = useState<'credits' | 'calling'>('credits');
  if (!callingSpend) {
    return <OwnerAiBusinessSummaryWorkspace spec={spec} view="CREDITS" />;
  }
  return (
    <PageShell>
      <PageHeader
        spec={{ ...spec, primaryAction: undefined }}
        description="Track AI and platform email credits alongside dealership calling spend."
      />
      <UnderlineTabs
        ariaLabel="Credits and calling spend views"
        value={tab}
        onValueChange={(value) => setTab(value as typeof tab)}
        tabs={[
          { value: 'credits', label: 'AI & Email Credits' },
          { value: 'calling', label: 'Calling Spend' },
        ]}
      />
      {tab === 'credits' ? (
        <OwnerAiBusinessSummaryWorkspace spec={spec} view="CREDITS" embedded />
      ) : (
        callingSpend
      )}
    </PageShell>
  );
}
