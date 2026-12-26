'use client';

import { SignInRulesCard } from './sign-in-rules-card';
import { TenantSecurityPanel } from './tenant-security-panel';
import { UserSessionsCard } from './user-sessions-card';
import { KpiGrid } from '@/components/shared/kpi-grid';
import { humanizeEnum } from '@/lib/format';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { ErrorState } from '@/components/shared/page-states';
import { useQuery } from '@tanstack/react-query';
import {
  CheckCircle2,
  CircleAlert,
  KeyRound,
  ShieldCheck,
  ShieldEllipsis,
  UserRoundCheck,
} from 'lucide-react';
import { SecurityWorkspaceSkeleton } from '@/components/skeletons';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import type { PageSpec } from '@/lib/domain';
import { fetchSecurityPosture } from './security-workspace-api';

function formatDate(value: string) {
  return new Intl.DateTimeFormat('en-IN', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'Asia/Kolkata',
  }).format(new Date(value));
}

// Role keys and scopes arrive as `client_admin` / `ALL_BRANCHES`; show them as words.
function readable(value: string | null | undefined) {
  return value ? humanizeEnum(value.replace(/-/g, '_').toUpperCase()) : 'Unavailable';
}

export function SecurityWorkspace({
  spec,
  tenantOverview = false,
}: {
  spec: PageSpec;
  /** System Administrator: security for every account they manage, not just their own. */
  tenantOverview?: boolean;
}) {
  const session = useWorkspaceSession();
  const query = useQuery({
    queryKey: ['security-posture', ...workspaceQueryScope(session)],
    queryFn: ({ signal }) => fetchSecurityPosture(signal),
    staleTime: 60_000,
  });
  if (query.isPending) return <SecurityWorkspaceSkeleton />;
  if (query.isError || !query.data)
    return (
      <PageShell>
        <PageHeader spec={{ ...spec, primaryAction: undefined }} />
        <ErrorState
          title="Security posture could not be loaded"
          description="Confirm your role and MFA assurance, then try again."
          onRetry={() => void query.refetch()}
          retrying={query.isFetching}
        />
      </PageShell>
    );
  const { context, assurance } = query.data;
  const mfaVerified = context.mfa_satisfied && assurance.currentLevel === 'aal2';
  const codeOff = !mfaVerified && !context.mfa_required;
  return (
    <PageShell>
      <PageHeader
        spec={{ ...spec, primaryAction: undefined }}
        description={
          tenantOverview
            ? 'MFA, locked accounts and failed sign-ins for everyone you manage, then your own session.'
            : 'Sign-in security for your session and recent security activity. It does not claim external monitoring, backups, or threat detection.'
        }
      />
      {tenantOverview ? (
        <>
          <TenantSecurityPanel scopeKey={workspaceQueryScope(session)} />
          <SignInRulesCard scopeKey={workspaceQueryScope(session)} />
          <h2 className="pt-2 text-base font-semibold">Your session</h2>
        </>
      ) : null}
      <KpiGrid
        metrics={[
          {
            label: 'MFA assurance',
            value: mfaVerified ? 'Verified' : codeOff ? 'Not required' : 'Needs attention',
            helper: `Current session: ${assurance.currentLevel.toUpperCase()}`,
            icon: ShieldCheck,
            tone: mfaVerified ? 'emerald' : codeOff ? 'blue' : 'rose',
          },
          {
            label: 'Role',
            value: readable(context.role_key ?? session?.roleKey),
            helper: 'Authenticated route role',
            icon: KeyRound,
            tone: 'blue',
          },
          {
            label: 'Data scope',
            value: readable(context.data_scope ?? session?.dataScope),
            helper: 'Access remains RLS enforced',
            icon: UserRoundCheck,
            tone: 'violet',
          },
          {
            label: 'Tenant status',
            value: readable(context.tenant_status ?? 'PLATFORM'),
            helper: `Access destination: ${readable(context.destination)}`,
            icon: ShieldEllipsis,
            tone: 'amber',
          },
        ]}
      />
      <div className="grid gap-5 lg:grid-cols-2">
        <Card className="shadow-none">
          <CardHeader>
            <CardTitle className="text-base">Access controls in effect</CardTitle>
            <CardDescription>
              These are the current evaluated controls, not configurable settings on this page.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            {[
              {
                label: 'Privileged MFA policy',
                value: context.mfa_required ? 'Required' : 'Not required',
                ok: mfaVerified || !context.mfa_required,
              },
              {
                label: 'MFA session level',
                value: assurance.currentLevel.toUpperCase(),
                ok: assurance.currentLevel === 'aal2' || codeOff,
              },
              {
                label: 'Support maintenance controller',
                value: context.support_controller ? 'Authorized' : 'Not active',
                ok: true,
              },
            ].map((item) => (
              <div
                key={item.label}
                className="flex items-center justify-between gap-3 rounded-lg border p-3"
              >
                <div className="flex items-center gap-2">
                  <span className={item.ok ? 'text-emerald-600' : 'text-amber-600'}>
                    {item.ok ? (
                      <CheckCircle2 className="size-4" />
                    ) : (
                      <CircleAlert className="size-4" />
                    )}
                  </span>
                  <span className="text-sm font-medium">{item.label}</span>
                </div>
                <Badge variant={item.ok ? 'success' : 'secondary'}>{item.value}</Badge>
              </div>
            ))}
          </CardContent>
        </Card>
        <Card className="shadow-none">
          <CardHeader>
            <CardTitle className="text-base">Recent authorized audit activity</CardTitle>
            <CardDescription>
              Newest records visible within your audit-log permission and scope.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            {query.data.auditEvents.length ? (
              query.data.auditEvents.map((event) => (
                <div
                  key={event.id}
                  className="flex items-start justify-between gap-3 border-b pb-3 last:border-0 last:pb-0"
                >
                  <div className="min-w-0 break-words">
                    <p className="text-sm font-medium">{event.action}</p>
                    <p className="mt-0.5 text-xs text-muted-foreground">{event.resource_type}</p>
                  </div>
                  <span className="shrink-0 text-xs text-muted-foreground">
                    {formatDate(event.created_at)}
                  </span>
                </div>
              ))
            ) : (
              <p className="py-6 text-center text-sm text-muted-foreground">
                No audit records are available in your current scope.
              </p>
            )}
          </CardContent>
        </Card>
      </div>
      <UserSessionsCard scopeKey={workspaceQueryScope(session)} />
    </PageShell>
  );
}
