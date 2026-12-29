'use client';

import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { Activity, CalendarDays, Coins, Gauge, MapPin, Sparkles, Users } from 'lucide-react';
import { useState } from 'react';
import { EChart } from '@/components/charts/e-chart';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { KpiGrid } from '@/components/shared/kpi-grid';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { SectionCard } from '@/components/shared/section-card';
import { Progress } from '@/components/ui/progress';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { PlanUsageCard } from '@/features/platform/plan-usage-card';
import { ReasonDialog } from '@/features/platform/reason-dialog';
import type { Metric, PageSpec } from '@/lib/domain';
import { formatDateTime, formatDayMonth, formatNumber } from '@/lib/format';
import {
  aiUsagePeriods,
  fetchTenantAiUsage,
  setTenantAiFeature,
  type AiUsagePeriod,
  type TenantAiUsage,
} from './tenant-ai-usage-api';

const featureNames: Record<string, string> = {
  TRANSCRIPTION: 'Call transcription',
  CALL_SUMMARY: 'Call summary',
  FIELD_EXTRACTION: 'Field suggestions',
  FIELD_AUTO_FILL: 'Fill empty fields by itself',
  BUSINESS_SUMMARY: 'AI business summary',
  AI_IMAGE: 'Image and content AI',
  VEHICLE_COMPARISON: 'Competitor comparison',
  REVIEW_REPHRASE: 'Review drafts',
  TRACKING: 'Live tracking boost',
  OTHER: 'Other AI',
};

const featureHelp: Record<string, string> = {
  TRANSCRIPTION: 'Turns call recordings into text.',
  CALL_SUMMARY: 'Writes a short summary of each call.',
  FIELD_EXTRACTION: 'Suggests lead fields from a call for a person to review.',
  FIELD_AUTO_FILL:
    'After a call summary, AI fills model, variant, budget, purchase time, finance, exchange, test drive and competitors, only where the lead has nothing. No extra Credits.',
  BUSINESS_SUMMARY: "The Business Owner's AI business summary.",
  AI_IMAGE: 'Marketing captions, posts and images.',
  VEHICLE_COMPARISON: 'AI talking points on the competitor comparison.',
  REVIEW_REPHRASE: 'The three review drafts customers can pick on the review form.',
};

function name(key: string) {
  return featureNames[key] ?? key.replaceAll('_', ' ').toLowerCase();
}

function UsageSkeleton() {
  return (
    <PageShell>
      <Skeleton className="h-12 w-72" />
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {Array.from({ length: 8 }, (_, index) => (
          <Skeleton key={index} className="h-24" />
        ))}
      </div>
      <Skeleton className="h-80" />
    </PageShell>
  );
}

function FeatureSwitches({ data }: { data: TenantAiUsage }) {
  const queryClient = useQueryClient();
  const [pending, setPending] = useState<{ key: string; enabled: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const mostUsed = Math.max(1, ...data.features.map((feature) => feature.credits_used));
  return (
    <SectionCard
      title="AI features"
      description="Turn a feature off to stop it spending Credits. Saved results stay readable."
      flush
    >
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Feature</TableHead>
            <TableHead className="w-48">Share of Credits</TableHead>
            <TableHead className="w-24 text-right">On</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {data.features.map((feature) => (
            <TableRow
              key={feature.feature_key}
              className={feature.enabled ? undefined : 'bg-muted/30 text-muted-foreground'}
            >
              <TableCell>
                <p className="text-sm font-medium">{name(feature.feature_key)}</p>
                <p className="text-xs text-muted-foreground">{featureHelp[feature.feature_key]}</p>
              </TableCell>
              <TableCell>
                <div className="flex items-center gap-2">
                  <div className="min-w-0 flex-1">
                    <Progress
                      value={(feature.credits_used / mostUsed) * 100}
                      className="h-1.5"
                      indicatorClassName={feature.enabled ? 'bg-violet-500' : 'bg-slate-300'}
                      aria-label={`${name(feature.feature_key)} Credits`}
                    />
                  </div>
                  <span className="w-10 text-right text-xs tabular-nums">
                    {formatNumber(feature.credits_used)}
                  </span>
                </div>
              </TableCell>
              <TableCell className="text-right">
                <Switch
                  aria-label={`${name(feature.feature_key)} ${feature.enabled ? 'on' : 'off'}`}
                  checked={feature.enabled}
                  disabled={!data.can_manage_features}
                  onCheckedChange={() => {
                    setError(null);
                    setPending({ key: feature.feature_key, enabled: !feature.enabled });
                  }}
                />
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {pending ? (
        <ReasonDialog
          open
          onOpenChange={(open) => !open && setPending(null)}
          title={`${pending.enabled ? 'Turn on' : 'Turn off'} ${name(pending.key)}`}
          description={
            pending.key === 'FIELD_AUTO_FILL'
              ? pending.enabled
                ? 'From the next call summary, AI fills empty lead fields by itself again.'
                : 'AI only suggests from the next call summary on. Values it already filled stay.'
              : pending.enabled
                ? `${name(pending.key)} can spend Credits again.`
                : `Nobody in the dealership can run ${name(pending.key).toLowerCase()} until it is turned back on. Results already saved stay visible.`
          }
          confirmLabel={pending.enabled ? 'Turn on' : 'Turn off'}
          destructive={!pending.enabled}
          error={error}
          onConfirm={async (reason) => {
            try {
              await setTenantAiFeature({
                featureKey: pending.key,
                enabled: pending.enabled,
                reason,
              });
              setPending(null);
              void queryClient.invalidateQueries({ queryKey: ['tenant-ai-usage'] });
            } catch (caught) {
              setError(
                caught instanceof Error ? caught.message : 'The feature could not be changed.',
              );
            }
          }}
        />
      ) : null}
    </SectionCard>
  );
}

export function TenantAiUsageWorkspace({
  spec,
}: {
  spec: PageSpec;
  /** The Business Owner also sees what the dealership pays for the CRM. */
}) {
  const session = useWorkspaceSession();
  const [days, setDays] = useState<AiUsagePeriod>(30);
  const [hoveredUserIndex, setHoveredUserIndex] = useState<number | null>(null);
  const query = useQuery({
    queryKey: ['tenant-ai-usage', ...workspaceQueryScope(session), days],
    queryFn: ({ signal }) => fetchTenantAiUsage(days, signal),
    staleTime: 60_000,
    placeholderData: keepPreviousData,
  });

  if (query.isPending) return <UsageSkeleton />;
  if (query.isError || !query.data)
    return (
      <PageShell>
        <PageHeader spec={{ ...spec, primaryAction: undefined }} />
        <ErrorState
          title="AI usage is unavailable"
          description="This page needs organization-wide access with permission to view Credits."
          onRetry={() => void query.refetch()}
          retrying={query.isFetching}
        />
      </PageShell>
    );

  const data = query.data;
  const { kpis } = data;
  const metrics: Metric[] = [
    {
      label: `Used · ${days} days`,
      value: formatNumber(kpis.credits_used),
      icon: Gauge,
      tone: 'bg-violet-50 text-violet-600',
      // Net of refunds. Spend with no user (customer review drafts, scheduled jobs) is
      // part of the total but missing from the user table.
      helper:
        kpis.unattributed_credits > 0 && kpis.credits_used > 0
          ? `${formatNumber(Math.min(kpis.unattributed_credits, kpis.credits_used))} not tied to a user`
          : 'After refunds',
    },
    {
      label: 'Used today',
      value: formatNumber(kpis.used_today),
      icon: Activity,
      tone: 'bg-blue-50 text-blue-600',
    },
    {
      label: 'Active AI users',
      value: formatNumber(kpis.active_ai_users),
      icon: Users,
      tone: 'bg-teal-50 text-teal-600',
    },
    {
      label: 'Features on',
      value: `${data.features.filter((feature) => feature.enabled).length} of ${data.features.length}`,
      icon: Sparkles,
      tone: 'bg-amber-50 text-amber-600',
    },
  ];
  const walletShare =
    kpis.credits_allocated > 0
      ? Math.max(0, Math.min(100, (kpis.credits_remaining / kpis.credits_allocated) * 100))
      : 0;
  const walletTone =
    walletShare >= 40 ? 'bg-emerald-500' : walletShare >= 15 ? 'bg-amber-500' : 'bg-rose-500';
  // At this month's pace, roughly how many days the wallet lasts.
  const dayOfMonth = Number(
    new Intl.DateTimeFormat('en-IN', { day: 'numeric', timeZone: 'Asia/Kolkata' }).format(
      new Date(),
    ),
  );
  const dailyPace = kpis.used_this_month / Math.max(1, dayOfMonth);
  const daysLeft = dailyPace > 0 ? Math.floor(kpis.credits_remaining / dailyPace) : null;
  const hasDaily = data.daily.some(
    (day) => day.transcription + day.summary + day.extraction + day.other > 0,
  );

  return (
    <PageShell>
      <PageHeader
        spec={{ ...spec, primaryAction: undefined }}
        description="Credits spent on AI by feature and by user. Go Digital Marketing adds Credits; you decide which features may spend them."
        actions={
          <Tabs
            value={String(days)}
            onValueChange={(value) => setDays(Number(value) as AiUsagePeriod)}
          >
            <TabsList>
              {aiUsagePeriods.map((value) => (
                <TabsTrigger key={value} value={String(value)}>
                  {value} days
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
        }
      />
      <SectionCard
        title="Credits wallet"
        description="One wallet for AI, platform email and tracking. 1 Credit = ₹1."
      >
        <div className="grid gap-6 lg:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)] lg:items-center">
          <div className="space-y-3">
            <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
              <p className="text-3xl font-semibold tabular-nums">
                {formatNumber(kpis.credits_remaining)}
              </p>
              <p className="text-sm text-muted-foreground">
                left of {formatNumber(kpis.credits_allocated)} added
              </p>
            </div>
            <Progress
              value={walletShare}
              className="h-3"
              indicatorClassName={walletTone}
              aria-label="Credits left"
            />
            <p className="text-xs text-muted-foreground">
              {daysLeft === null
                ? 'Nothing spent this month yet.'
                : `At this month's pace (${formatNumber(Math.round(dailyPace))} a day) the wallet lasts about ${formatNumber(daysLeft)} more days.`}{' '}
              Go Digital Marketing adds Credits.
            </p>
          </div>
          <div className="grid grid-cols-3 gap-2 text-center">
            {(
              [
                ['This month', kpis.used_this_month, CalendarDays],
                ['Tracking boosts', data.tracking.boost_sessions, MapPin],
                ['Boost Credits', data.tracking.credits_used, Coins],
              ] as const
            ).map(([label, value, Icon]) => (
              <div key={label} className="rounded-lg bg-muted/50 p-3">
                <Icon className="mx-auto mb-1 size-4 text-muted-foreground" />
                <p className="text-lg font-semibold tabular-nums">{formatNumber(value)}</p>
                <p className="text-[11px] text-muted-foreground">{label}</p>
              </div>
            ))}
          </div>
        </div>
      </SectionCard>
      <PlanUsageCard />
      <KpiGrid metrics={metrics} />
      <div className="grid gap-5 xl:grid-cols-12">
        <SectionCard
          title="Usage over time"
          description="Credits per day, by feature"
          className="min-w-0 xl:col-span-8"
        >
          {hasDaily ? (
            <EChart
              kind="line"
              data={data.daily.map((day) => ({ name: formatDayMonth(day.date), value: 0 }))}
              series={[
                { name: 'Transcription', values: data.daily.map((day) => day.transcription) },
                { name: 'Summary', values: data.daily.map((day) => day.summary) },
                { name: 'Field suggestions', values: data.daily.map((day) => day.extraction) },
                { name: 'Other AI', values: data.daily.map((day) => day.other) },
              ]}
              className="h-[300px]"
            />
          ) : (
            <EmptyState bare title="No AI Credits spent in this period" />
          )}
        </SectionCard>
        <SectionCard
          title="By feature"
          description="Share of Credits"
          className="min-w-0 xl:col-span-4"
        >
          {data.by_feature.length ? (
            (() => {
              const featurePalette = [
                '#2563eb',
                '#0ea5e9',
                '#14b8a6',
                '#f59e0b',
                '#8b5cf6',
                '#ef4444',
                '#22c55e',
                '#ec4899',
              ];
              const sorted = [...data.by_feature].sort((a, b) => b.value - a.value);
              const total = sorted.reduce((sum, entry) => sum + entry.value, 0);
              const maxVal = Math.max(1, ...sorted.map((entry) => entry.value));
              const sliceColors = sorted.map(
                (_, index) => featurePalette[index % featurePalette.length],
              );
              return (
                <div>
                  <EChart
                    kind="donut"
                    hideLegend
                    colors={sliceColors}
                    data={sorted.map((entry) => ({
                      name: name(entry.name),
                      value: entry.value,
                    }))}
                    className="h-[190px]"
                  />
                  <ul className="mt-3 space-y-2 border-t border-slate-100 pt-3">
                    {sorted.map((entry, index) => (
                      <li key={entry.name} className="space-y-1 text-xs">
                        <div className="flex items-center justify-between gap-2">
                          <span className="flex min-w-0 items-center gap-2 text-heading">
                            <span
                              className="size-2 shrink-0 rounded-full"
                              style={{ backgroundColor: sliceColors[index] }}
                            />
                            <span className="truncate font-medium">{name(entry.name)}</span>
                          </span>
                          <span className="shrink-0 tabular-nums text-muted-foreground">
                            <span className="font-medium text-heading">
                              {formatNumber(entry.value)}
                            </span>{' '}
                            · {total ? Math.round((entry.value / total) * 100) : 0}%
                          </span>
                        </div>
                        <Progress
                          className="h-1 bg-slate-100"
                          value={Math.min(Math.round((entry.value / maxVal) * 100), 100)}
                        />
                      </li>
                    ))}
                  </ul>
                </div>
              );
            })()
          ) : (
            <EmptyState bare title="Nothing to show yet" />
          )}
        </SectionCard>
      </div>
      <div className="grid gap-5 xl:grid-cols-12">
        <SectionCard
          title="Top users"
          description="Most Credits in the period"
          className="min-w-0 xl:col-span-5"
        >
          {data.by_user.length ? (
            (() => {
              const topUsers = data.by_user.slice(0, 10);
              const hoveredUser =
                hoveredUserIndex === null ? null : (topUsers[hoveredUserIndex] ?? null);
              return (
                <>
                  <EChart
                    kind="bar"
                    data={topUsers.map((user) => ({
                      name: user.full_name,
                      value: user.credits_used,
                    }))}
                    onHoverIndex={setHoveredUserIndex}
                    className="h-[275px]"
                  />
                  <p className="mt-1.5 text-center text-[11px] tabular-nums text-muted-foreground">
                    {hoveredUser
                      ? `${hoveredUser.full_name}: ${formatNumber(hoveredUser.credits_used)} Credits`
                      : 'Point at a bar to see Credits used'}
                  </p>
                </>
              );
            })()
          ) : (
            <EmptyState bare title="No user has used AI in this period" />
          )}
        </SectionCard>
        <div className="min-w-0 xl:col-span-7">
          <FeatureSwitches data={data} />
        </div>
      </div>
      <SectionCard title="Usage by user" description="Up to 25 users, highest first" flush>
        <div className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>User</TableHead>
                <TableHead>Role</TableHead>
                <TableHead>Branch</TableHead>
                <TableHead className="text-right">Transcription</TableHead>
                <TableHead className="text-right">Summary</TableHead>
                <TableHead className="text-right">Field suggestions</TableHead>
                <TableHead className="text-right">Credits</TableHead>
                <TableHead>Last used</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.by_user.map((user) => (
                <TableRow key={user.user_id} className="hover:bg-slate-50/80">
                  <TableCell className="font-medium">{user.full_name}</TableCell>
                  <TableCell className="text-sm">{user.role_name ?? '—'}</TableCell>
                  <TableCell className="text-sm">{user.branch_name ?? '—'}</TableCell>
                  <TableCell className="text-right tabular-nums">
                    {formatNumber(user.transcription)}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {formatNumber(user.summary)}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {formatNumber(user.extraction)}
                  </TableCell>
                  <TableCell className="text-right font-medium tabular-nums">
                    {formatNumber(user.credits_used)}
                  </TableCell>
                  <TableCell className="text-sm text-muted-foreground">
                    {formatDateTime(user.last_used_at)}
                  </TableCell>
                </TableRow>
              ))}
              {!data.by_user.length ? (
                <TableRow>
                  <TableCell colSpan={8} className="h-24 text-center text-sm text-muted-foreground">
                    No user has used AI in this period.
                  </TableCell>
                </TableRow>
              ) : null}
            </TableBody>
          </Table>
        </div>
      </SectionCard>
    </PageShell>
  );
}
