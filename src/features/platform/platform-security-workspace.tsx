'use client';

import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { AlertTriangle, KeyRound, Lock, ShieldAlert, ShieldCheck, UsersRound } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { EChart } from '@/components/charts/e-chart';
import { DateRangeField } from '@/components/shared/date-range-dialog';
import { KpiGrid } from '@/components/shared/kpi-grid';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { SectionCard } from '@/components/shared/section-card';
import { TablePagination } from '@/components/shared/table-pagination';
import { SecurityWorkspaceSkeleton } from '@/components/skeletons';
import { Badge } from '@/components/ui/badge';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { useCursorPages } from '@/hooks/use-cursor-pages';
import type { Metric, PageSpec } from '@/lib/domain';
import { plainAction } from '@/lib/plain-action';
import { fetchPlatformSecurity, securityActions, type LogCursor } from './governance-api';

const dateTime = new Intl.DateTimeFormat('en-IN', {
  day: '2-digit',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});
const riskVariant = { HIGH: 'destructive', MEDIUM: 'warning', LOW: 'secondary' } as const;
const actionLabel: Record<string, string> = {
  'security.login_failed': 'Failed password',
  'security.mfa_failed': 'Failed authenticator code',
  'security.login_locked': 'Sign-in locked',
  'security.login_unlocked': 'Sign-in unlocked',
};

function dayStart(value: string) {
  return value ? new Date(`${value}T00:00:00`).toISOString() : null;
}
function dayEnd(value: string) {
  return value
    ? new Date(new Date(`${value}T00:00:00`).getTime() + 86_400_000).toISOString()
    : null;
}

/**
 * Platform security: sign-in failures, lockouts and MFA coverage across every dealership.
 * Raw sign-in subjects are hashed at the source, so the page shows counts, not addresses.
 */
export function PlatformSecurityWorkspace({ spec }: { spec: PageSpec }) {
  const [action, setAction] = useState<string>('all');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [pageSize, setPageSize] = useState<25 | 50 | 100>(25);
  const pages = useCursorPages<LogCursor>();
  const query = useQuery({
    queryKey: ['platform-security', action, from, to, pageSize, pages.cursor],
    queryFn: ({ signal }) =>
      fetchPlatformSecurity(
        {
          action: action === 'all' ? null : action,
          from: dayStart(from),
          to: dayEnd(to),
          cursor: pages.cursor,
          pageSize,
        },
        signal,
      ),
    placeholderData: keepPreviousData,
  });

  if (query.isPending) return <SecurityWorkspaceSkeleton />;
  if (query.isError || !query.data)
    return (
      <PageShell>
        <PageHeader spec={{ ...spec, primaryAction: undefined }} />
        <ErrorState
          title="Security events are unavailable"
          description="Try again. If it keeps failing, sign out and in again."
          onRetry={() => void query.refetch()}
        />
      </PageShell>
    );

  const { kpis, daily, rows, nextCursor } = query.data;
  const coverage = kpis.privileged_users
    ? Math.round((kpis.privileged_mfa_enrolled / kpis.privileged_users) * 100)
    : 100;
  const metrics: Metric[] = [
    {
      label: 'Platform admins',
      value: String(kpis.platform_admins),
      icon: UsersRound,
      href: '/super-admin/users-access',
    },
    {
      label: 'Admins with the code set up',
      value: `${coverage}%`,
      helper: `${kpis.privileged_mfa_enrolled} of ${kpis.privileged_users} admins`,
      icon: KeyRound,
      tone: coverage < 100 ? 'warning' : 'success',
    },
    {
      label: 'Failed sign-ins · 24h',
      value: String(kpis.failed_logins_24h),
      helper: `${kpis.failed_mfa_24h} failed authenticator codes`,
      icon: ShieldAlert,
      tone: kpis.failed_logins_24h > 20 ? 'warning' : 'default',
    },
    {
      label: 'Locked now',
      value: String(kpis.locked_now),
      icon: Lock,
      tone: kpis.locked_now ? 'warning' : 'default',
    },
    {
      label: 'Suspicious accounts · 24h',
      value: String(kpis.suspicious_subjects),
      helper: '5+ failures from 2+ addresses',
      icon: kpis.suspicious_subjects ? AlertTriangle : ShieldCheck,
      tone: kpis.suspicious_subjects ? 'destructive' : 'success',
    },
  ];
  const changeFilter = (apply: () => void) => {
    apply();
    pages.reset();
  };

  return (
    <PageShell>
      <PageHeader
        spec={{ ...spec, primaryAction: undefined }}
        description="Sign-in failures, lockouts and authenticator coverage across the platform. Each dealership's own security settings stay with its System Administrator."
      />
      <KpiGrid metrics={metrics} />
      <SectionCard
        title="Failed sign-ins · last 14 days"
        description="Passwords and authenticator codes, per day."
      >
        <EChart
          kind="line"
          data={daily}
          seriesNames={['Password', 'Authenticator']}
          className="h-64"
        />
      </SectionCard>
      <SectionCard
        title="Security events"
        description="Newest first. Rows cannot be changed."
        flush
      >
        <div className="flex flex-col gap-3 border-b p-4 md:flex-row md:items-end">
          <div className="grid gap-1.5">
            <span className="text-xs text-muted-foreground">Event</span>
            <Select value={action} onValueChange={(value) => changeFilter(() => setAction(value))}>
              <SelectTrigger className="md:w-56" aria-label="Event">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All events</SelectItem>
                {securityActions.map((value) => (
                  <SelectItem key={value} value={value}>
                    {actionLabel[value]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="grid gap-1.5 md:w-64">
            <span className="text-xs text-muted-foreground">Date range</span>
            <DateRangeField
              value={{ from, to }}
              pastOnly
              title="Security event date range"
              description="Show sign-in and security events recorded in this period (IST)."
              onApply={(range) =>
                changeFilter(() => {
                  setFrom(range.from);
                  setTo(range.to);
                })
              }
            />
          </div>
        </div>
        <div className={query.isFetching ? 'overflow-x-auto opacity-65' : 'overflow-x-auto'}>
          {rows.length ? (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Time</TableHead>
                  <TableHead>Event</TableHead>
                  <TableHead>Risk</TableHead>
                  <TableHead>User</TableHead>
                  <TableHead>Dealership</TableHead>
                  <TableHead className="text-right">
                    <span className="sr-only">Open</span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((row) => (
                  <TableRow key={row.id}>
                    <TableCell className="whitespace-nowrap text-xs text-muted-foreground">
                      {dateTime.format(new Date(row.created_at))}
                    </TableCell>
                    <TableCell className="font-medium">
                      {actionLabel[row.action] ?? plainAction(row.action)}
                    </TableCell>
                    <TableCell>
                      <Badge variant={riskVariant[row.risk]}>{row.risk.toLowerCase()}</Badge>
                    </TableCell>
                    <TableCell className="text-sm">
                      {row.actor_name ?? (
                        <span className="text-muted-foreground">Unknown account</span>
                      )}
                      {row.actor_email ? (
                        <span className="block text-xs text-muted-foreground">
                          {row.actor_email}
                        </span>
                      ) : null}
                    </TableCell>
                    <TableCell className="text-sm">
                      {row.organization_id ? (
                        <Link
                          className="text-blue-700 hover:underline"
                          href={`/super-admin/dealerships/${row.organization_id}`}
                        >
                          {row.organization_name}
                        </Link>
                      ) : (
                        <span className="text-muted-foreground">Platform</span>
                      )}
                    </TableCell>
                    <TableCell className="text-right">
                      <Link
                        className="text-sm text-blue-700 hover:underline"
                        href={`/super-admin/audit-logs/${row.id}`}
                      >
                        Details
                      </Link>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          ) : (
            <EmptyState
              bare
              title="No security events"
              description="Nothing matches these filters."
            />
          )}
        </div>
        <TablePagination
          page={pages.page}
          pageSize={pageSize}
          hasNextPage={Boolean(nextCursor)}
          onPageChange={(next) => (next < pages.page ? pages.previous() : pages.next(nextCursor))}
          onPageSizeChange={(size) => changeFilter(() => setPageSize(size))}
        />
      </SectionCard>
    </PageShell>
  );
}
