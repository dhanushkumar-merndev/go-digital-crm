'use client';

import { useQuery } from '@tanstack/react-query';
import { CheckCircle2, TriangleAlert } from 'lucide-react';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { EChart } from '@/components/charts/e-chart';
import { Meter } from '@/components/shared/meter';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { ErrorState } from '@/components/shared/page-states';
import { SectionCard } from '@/components/shared/section-card';
import { UserSessionsCard } from '@/features/administration/user-sessions-card';
import type { PageSpec } from '@/lib/domain';
import { formatDate, formatDateTime } from '@/lib/format';
import { fetchOwnerSecurity } from './owner-desk-api';
import { OwnerLoading, ownerColors } from './owner-parts';

const names = (people: string[]) =>
  people.length > 3
    ? `${people.slice(0, 3).join(', ')} and ${people.length - 3} more`
    : people.join(', ');

const known: Record<string, string> = {
  'owner.limits_saved': 'changed your approval limits',
  'customer.merged': 'merged two customer records',
  'customer.merge_undone': 'undid a customer merge',
  'integration.connected': 'connected an app',
  'integration.disconnected': 'disconnected an app',
  'integration.removed': 'removed an app',
  'user.created': 'added a user',
  'user.invited': 'invited a user',
  'user.disabled': 'disabled a user',
  'user.updated': 'changed a user',
  'branch.updated': 'changed a showroom',
  'branch.created': 'added a showroom',
  'branch.holiday_added': 'added a showroom holiday',
  'branch.holiday_removed': 'removed a showroom holiday',
  'user_role_assignments.created': 'gave someone a role',
  'user_role_assignments.changed': 'changed someone’s role',
  'user_role_assignments.removed': 'took a role away from someone',
  'user_branch_access.created': 'gave someone a showroom',
  'user_branch_access.changed': 'changed someone’s showrooms',
  'user_branch_access.removed': 'took a showroom away from someone',
  'user.work_handed_over': 'handed over someone’s work',
  'user.leave_added': 'added staff leave',
  'user.leave_cancelled': 'cancelled staff leave',
  'role.created': 'made a new role',
  'role.updated': 'changed what a role can do',
  'role.permission.granted': 'gave a role a new right',
  'role.permission_set.saved': 'changed what a role can do',
  'role.builtin_changed': 'changed what a role can do',
  'role.builtin_reset': 'put a role back to normal',
  'role.archived': 'removed a role',
  'role.restored': 'brought back a role',
  'role.module_access_changed': 'changed which pages a role sees',
  'role_permission.revoked': 'took a right away from a role',
  'security.login_locked': 'was locked after wrong passwords',
  'security.login_unlocked': 'unlocked a person',
  'security.password_reset_sent': 'sent a password reset',
  'security.sign_in_rules_changed': 'changed the sign-in rules',
  'support.requested': 'asked to enter your CRM',
  'support.approved': 'let Go Digital support in',
  'support.ended': 'ended a support visit',
};
/** "role.permission.granted" reads as "role permission granted" when it has no sentence of its own. */
const inWords = (action: string) => known[action] ?? action.replace(/[._]+/g, ' ');

export function OwnerSecurityPage({ spec }: { spec: PageSpec }) {
  const scope = workspaceQueryScope(useWorkspaceSession());
  const query = useQuery({
    queryKey: ['owner-security', ...scope],
    queryFn: ({ signal }) => fetchOwnerSecurity(signal),
    staleTime: 60_000,
  });
  const data = query.data;
  const problems = data
    ? [
        data.locked.length > 0 && {
          title: `${data.locked.length} ${data.locked.length === 1 ? 'person is' : 'people are'} locked out`,
          detail: `${names(data.locked)}. Your Client Admin can unlock them.`,
          color: ownerColors.act,
        },
        data.failed_people.length > 0 && {
          title: 'Many wrong passwords in the last 14 days',
          detail: `${data.failed_people.map((row) => `${row.name} (${row.count})`).join(', ')}. Ask them if it was them.`,
          color: ownerColors.act,
        },
        !data.code_on && {
          title: 'Sign-in asks for a password only',
          detail:
            'The phone code for owners and admins is switched off for the whole platform. Ask Go Digital to switch it on.',
          color: ownerColors.watch,
        },
        data.unused.length > 0 && {
          title: `${data.unused.length} ${data.unused.length === 1 ? 'person has' : 'people have'} not signed in for 60 days`,
          detail: `${names(data.unused)}. Ask your Client Admin to disable anyone who has left.`,
          color: ownerColors.watch,
        },
      ].filter((item) => item !== false)
    : [];
  return (
    <PageShell>
      <PageHeader
        spec={{ ...spec, primaryAction: undefined, readOnly: false }}
        description="Who can get into your CRM, and anything that looks wrong."
      />
      {query.isPending ? (
        <OwnerLoading />
      ) : query.isError || !data ? (
        <ErrorState
          title="Security could not be loaded"
          onRetry={() => void query.refetch()}
          retrying={query.isFetching}
        />
      ) : (
        <>
          <SectionCard title={problems.length ? 'Needs a look' : 'Nothing needs you'} flush>
            {problems.length ? (
              <ul className="divide-y">
                {problems.map((item) => (
                  <li key={item.title} className="flex items-start gap-3 px-4 py-3">
                    <TriangleAlert
                      className="mt-0.5 size-4 shrink-0"
                      style={{ color: item.color }}
                    />
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-heading">{item.title}</p>
                      <p className="break-words text-xs leading-5 text-muted-foreground">
                        {item.detail}
                      </p>
                    </div>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="flex items-center gap-2 px-4 py-4 text-sm text-heading-soft">
                <CheckCircle2 className="size-4 text-emerald-600" /> No locked accounts, no run of
                wrong passwords, no unused logins.
              </p>
            )}
          </SectionCard>
          <div className="grid gap-4 xl:grid-cols-2">
            <SectionCard title="People who can sign in" contentClassName="space-y-5">
              <Meter
                label="Signed in this week"
                tone="info"
                part={data.signed_in_week}
                whole={data.people}
                detail={`${data.people} people have a login`}
              />
              <Meter
                label="Set up a phone code"
                tone="info"
                part={data.with_code}
                whole={data.people}
                detail="A code from their phone makes a stolen password useless"
              />
            </SectionCard>
            <SectionCard title="Wrong passwords and codes, last 14 days">
              {data.failures.some((row) => row.count > 0) ? (
                <EChart
                  kind="bar"
                  className="h-44"
                  seriesNames={['Failed sign-ins', '']}
                  colors={[ownerColors.watch]}
                  data={data.failures.map((row) => ({
                    name: formatDate(row.day).replace(/ \d{4}$/, ''),
                    value: row.count,
                  }))}
                />
              ) : (
                <p className="text-sm text-muted-foreground">
                  None. Nobody typed a wrong password or code.
                </p>
              )}
            </SectionCard>
          </div>
          <SectionCard title="Recent important changes" flush>
            {data.changes.length ? (
              <ul className="divide-y">
                {data.changes.map((row) => (
                  <li
                    key={row.id}
                    className="flex flex-wrap items-baseline justify-between gap-x-3 px-4 py-2.5"
                  >
                    <p className="min-w-0 break-words text-sm text-heading-soft">
                      <span className="font-semibold text-heading">{row.who ?? 'The system'}</span>{' '}
                      {inWords(row.action)}
                    </p>
                    <span className="text-[11px] tabular-nums text-muted-foreground">
                      {formatDateTime(row.at)}
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="px-4 py-4 text-sm text-muted-foreground">No changes yet.</p>
            )}
          </SectionCard>
        </>
      )}
      <UserSessionsCard scopeKey={scope} title="Where you are signed in" />
    </PageShell>
  );
}
