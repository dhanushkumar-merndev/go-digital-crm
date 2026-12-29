'use client';

import { MutationCache, QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { ArrowLeft, Clock3 } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import {
  useWorkspaceSession,
  WorkspaceSessionProvider,
  type WorkspaceSession,
} from '@/components/providers/workspace-session-provider';
import { PageShell } from '@/components/shared/page-header';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { DealershipDetailSkeleton } from '@/components/skeletons';
import { Button } from '@/components/ui/button';
import { toast } from '@/components/ui/toast';
import { getPageSpec } from '@/config/page-specs';
import { AutomationRuleDetailWorkspace } from '@/features/administration/automation-rule-detail-workspace';
import { AutomationWorkspace } from '@/features/administration/automation-workspace';
import { BranchTeamWorkspace } from '@/features/administration/branch-team-workspace';
import { CustomFieldWorkspace } from '@/features/administration/custom-field-workspace';
import { MasterDataWorkspace } from '@/features/administration/master-data-workspace';
import { SystemHealthWorkspace } from '@/features/administration/system-health-workspace';
import { formatCountdown, useCountdown } from '@/hooks/use-countdown';
import { planErrorText } from '@/lib/plan-errors';
import { cn } from '@/lib/utils';
import { QUERY_GC_TIME_MS, QUERY_STALE_TIME_MS } from '@/lib/query/cache-policy';
import { openSupportCalls } from '@/lib/supabase/support-call';
import { fetchSupportAccess, type SupportAccess } from '../support-session-api';
import { supportAreaPages } from './support-areas';

type Area = SupportAccess['areas'][number];

function AreaPage({ area, base, ruleId }: { area: string; base: string; ruleId?: string }) {
  const spec = getPageSpec('client-admin', supportAreaPages[area].page);
  if (!spec) return null;
  switch (area) {
    case 'branches':
      return <BranchTeamWorkspace kind="branches" role={base} spec={spec} />;
    case 'teams':
      return <BranchTeamWorkspace kind="teams" teamPreset="ASSIGNMENT" role={base} spec={spec} />;
    case 'lists':
      return <MasterDataWorkspace spec={spec} />;
    case 'custom_fields':
      return <CustomFieldWorkspace spec={spec} />;
    case 'automation':
      return ruleId ? (
        <AutomationRuleDetailWorkspace ruleId={ruleId} role={base} />
      ) : (
        <AutomationWorkspace spec={spec} role={base} />
      );
    case 'health':
      return <SystemHealthWorkspace spec={spec} />;
    default:
      return null;
  }
}

/**
 * The dealership's own page, inside its own cache: nothing read here is kept after leaving or
 * mixed with the platform's data. Its calls start only once they carry the session.
 */
function OpenArea({
  session,
  area,
  base,
  ruleId,
}: {
  session: NonNullable<SupportAccess['session']>;
  area: Area;
  base: string;
  ruleId?: string;
}) {
  const viewer = useWorkspaceSession();
  const [ready, setReady] = useState(false);
  const [client] = useState(
    () =>
      new QueryClient({
        mutationCache: new MutationCache({
          onError: (error, _variables, _context, mutation) => {
            if (mutation.options.meta?.toast === false) return;
            toast.add({
              type: 'error',
              title: 'Could not save changes',
              description: planErrorText(error) ?? 'Please review the details and try again.',
            });
          },
        }),
        defaultOptions: {
          queries: {
            staleTime: QUERY_STALE_TIME_MS,
            gcTime: QUERY_GC_TIME_MS,
            refetchOnWindowFocus: false,
            retry: false,
          },
        },
      }),
  );
  useEffect(() => {
    const close = openSupportCalls({
      sessionId: session.id,
      area: area.area,
      functions: new Set(area.functions),
    });
    // The child pages may only start asking after the line above.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setReady(true);
    return () => {
      close();
      client.clear();
    };
  }, [area, client, session.id]);
  if (!ready || !viewer) return <DealershipDetailSkeleton />;
  const inside: WorkspaceSession = {
    ...viewer,
    organizationId: session.organization_id,
    organizationName: session.organization_name,
    roleKey: 'client-admin',
    dataScope: 'ALL_BRANCHES',
    scopeKey: `support:${session.id}:${area.area}`,
    permissions: area.permissions,
    support: true,
  };
  return (
    <WorkspaceSessionProvider session={inside}>
      <QueryClientProvider client={client}>
        <AreaPage area={area.area} base={base} ruleId={ruleId} />
      </QueryClientProvider>
    </WorkspaceSessionProvider>
  );
}

/** `/super-admin/support-sessions/<request>/<area>`: fixing one accepted part of a dealership. */
export function SupportWorkspace({
  requestId,
  area,
  ruleId,
}: {
  requestId: string;
  area: string;
  ruleId?: string;
}) {
  const query = useQuery({
    queryKey: ['support-workspace-access', requestId],
    queryFn: ({ signal }) => fetchSupportAccess(requestId, signal),
    refetchInterval: 30_000,
  });
  const session = query.data?.session ?? null;
  const left = useCountdown(session?.expires_at ?? null);
  const sessionHref = `/super-admin/support-sessions/${requestId}`;
  const back = (
    <Button asChild size="sm" variant="outline">
      <Link href={sessionHref}>
        <ArrowLeft className="size-4" /> Back to the session
      </Link>
    </Button>
  );

  if (query.isPending) return <DealershipDetailSkeleton />;
  if (query.isError)
    return (
      <PageShell>
        <ErrorState
          title="The support session could not be opened"
          description="Try again in a moment."
          onRetry={() => void query.refetch()}
          retrying={query.isFetching}
          action={back}
        />
      </PageShell>
    );
  const open = query.data.areas.find((entry) => entry.area === area);
  if (!session || left === 0)
    return (
      <PageShell>
        <EmptyState
          title="This support session is over"
          description="Nothing more can be changed. Ask the dealership for a new session if you need more time."
          action={back}
        />
      </PageShell>
    );
  if (!open)
    return (
      <PageShell>
        <EmptyState
          title="The dealership did not accept this part"
          description="Open one of the parts they accepted, or ask for a new session."
          action={back}
        />
      </PageShell>
    );

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-2 rounded-lg border bg-card px-3 py-2">
        {back}
        <nav aria-label="Accepted parts" className="flex flex-wrap gap-1">
          {query.data.areas.map((entry) => (
            <Link
              key={entry.area}
              href={`${sessionHref}/${supportAreaPages[entry.area]?.slug ?? ''}`}
              aria-current={entry.area === area ? 'page' : undefined}
              className={cn(
                'rounded-md px-3 py-1.5 text-sm font-medium text-muted-foreground hover:bg-muted',
                entry.area === area && 'bg-primary/10 text-primary',
              )}
            >
              {entry.label}
            </Link>
          ))}
        </nav>
        <span className="ml-auto flex items-center gap-1.5 text-sm tabular-nums text-muted-foreground">
          <Clock3 className="size-4" /> {formatCountdown(left)} left
        </span>
      </div>
      <OpenArea
        key={`${session.id}:${area}`}
        session={session}
        area={open}
        base={`super-admin/support-sessions/${requestId}`}
        ruleId={ruleId}
      />
    </div>
  );
}
