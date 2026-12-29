'use client';

import { useQuery } from '@tanstack/react-query';
import { z } from 'zod';
import { useWorkspaceSession } from '@/components/providers/workspace-session-provider';
import { SectionCard } from '@/components/shared/section-card';
import { Badge } from '@/components/ui/badge';
import { Progress } from '@/components/ui/progress';
import { Skeleton } from '@/components/ui/skeleton';
import { formatNumber } from '@/lib/format';
import { createClient } from '@/lib/supabase/client';

const planUsageSchema = z.object({
  plan: z.string().nullable(),
  support_level: z.string().nullable(),
  monthly_credits: z.coerce.number().nullable(),
  last_monthly_grant: z.string().nullable(),
  limits: z.array(
    z.object({
      key: z.string(),
      label: z.string(),
      unit: z.string(),
      used: z.coerce.number(),
      allowed: z.coerce.number().nullable(),
    }),
  ),
});
type PlanLimit = z.infer<typeof planUsageSchema>['limits'][number];

/** `organizationId` is for the Super Admin; without it, the signed-in user's own dealership. */
export function usePlanUsage(organizationId?: string) {
  const session = useWorkspaceSession();
  return useQuery({
    queryKey: ['plan-usage', organizationId ?? session?.organizationId ?? 'own'],
    staleTime: 60_000,
    queryFn: async ({ signal }) => {
      const client = createClient();
      const request = organizationId
        ? client.rpc('get_platform_plan_usage', { target_organization_id: organizationId })
        : client.rpc('get_my_plan_usage');
      const { data, error } = await request.abortSignal(signal);
      if (error) throw error;
      return planUsageSchema.parse(data);
    },
  });
}

function LimitRow({ limit }: { limit: PlanLimit }) {
  const unit = limit.unit ? ` ${limit.unit}` : '';
  const share = limit.allowed ? Math.min(100, (limit.used / limit.allowed) * 100) : 0;
  const full = limit.allowed !== null && limit.used >= limit.allowed;
  return (
    <div className="space-y-1.5">
      <div className="flex items-baseline justify-between gap-2 text-sm">
        <span className="font-medium">{limit.label}</span>
        <span className="tabular-nums text-muted-foreground">
          <span className={full ? 'font-semibold text-rose-600' : 'font-semibold text-foreground'}>
            {limit.used.toLocaleString('en-IN')}
          </span>
          {limit.allowed === null
            ? `${unit} · no limit`
            : ` of ${formatNumber(limit.allowed)}${unit}`}
        </span>
      </div>
      <Progress
        value={share}
        className="h-2"
        indicatorClassName={full ? 'bg-rose-500' : share >= 80 ? 'bg-amber-500' : 'bg-emerald-500'}
        aria-label={`${limit.label} used`}
      />
    </div>
  );
}

/** What the plan allows and how much is used. Nothing is ever removed when a limit is reached. */
export function PlanUsageCard({ organizationId }: { organizationId?: string }) {
  const query = usePlanUsage(organizationId);
  if (query.isPending) return <Skeleton className="h-52" />;
  // Someone who may not see the plan simply does not get the card.
  if (query.isError) return null;
  const { plan, limits, monthly_credits: credits } = query.data;
  const near = limits.filter((item) => item.allowed && item.used >= item.allowed * 0.8);
  return (
    <SectionCard
      title={plan ? `Plan: ${plan}` : 'No plan yet'}
      description={
        credits
          ? `${formatNumber(credits)} Credits are added on the 1st of every month. Unused Credits stay.`
          : 'This plan adds no monthly Credits.'
      }
      action={
        near.length ? (
          <Badge variant="warning">
            {near.length} {near.length === 1 ? 'limit' : 'limits'} almost full
          </Badge>
        ) : (
          <Badge variant="success">Within the plan</Badge>
        )
      }
    >
      <div className="grid gap-x-8 gap-y-4 sm:grid-cols-2 xl:grid-cols-3">
        {limits.map((limit) => (
          <LimitRow key={limit.key} limit={limit} />
        ))}
      </div>
    </SectionCard>
  );
}

/** Said before someone tries: the plan has no room for another connection. */
export function ConnectionLimitNotice() {
  const limit = usePlanUsage().data?.limits.find((item) => item.key === 'connections');
  if (!limit || limit.allowed === null || limit.used < limit.allowed) return null;
  return (
    <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
      <p className="font-semibold">
        Your plan allows {formatNumber(limit.allowed)} connections and all are in use.
      </p>
      <p className="mt-0.5">
        The ones you have keep working and can be connected again. For a new one, remove an old one
        or ask Go Digital Marketing for a bigger plan.
      </p>
    </div>
  );
}
