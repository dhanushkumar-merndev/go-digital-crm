'use client';

import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  KeyRound,
  LockKeyhole,
  LogOut,
  MailPlus,
  MonitorSmartphone,
  MoreHorizontal,
  Search,
  ShieldCheck,
  ShieldOff,
  UserCog,
  UserRoundX,
} from 'lucide-react';
import { useState } from 'react';
import { EChart } from '@/components/charts/e-chart';
import { Meter, ScoreRing, healthTone } from '@/components/shared/meter';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { SectionCard } from '@/components/shared/section-card';
import { TablePagination, type TablePageSize } from '@/components/shared/table-pagination';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { ReasonDialog } from '@/features/platform/reason-dialog';
import { useDebouncedValue } from '@/hooks/use-debounced-value';
import { formatDateTime, humanizeEnum } from '@/lib/format';
import { cn } from '@/lib/utils';
import {
  fetchTenantSecurity,
  type SecurityAccount,
  type TenantSecurity,
  type TenantSecurityFilter,
} from './security-workspace-api';
import {
  resetUserMfa,
  revokeUserSessions,
  sendUserAccessEmail,
  unlockUserLogin,
} from './users/user-workspace-api';

const filterLabels: Record<TenantSecurityFilter, string> = {
  ATTENTION: 'Needs attention',
  LOCKED: 'Locked',
  MFA_MISSING: 'MFA missing',
  FAILED: 'Failed sign-ins',
  ALL: 'Everyone',
};

/** Average of the meters, so one ring sums the card. */
function securityScore(kpis: TenantSecurity['kpis']) {
  const parts = [
    kpis.privileged ? kpis.privileged_mfa / kpis.privileged : 1,
    kpis.users ? (kpis.users - kpis.locked) / kpis.users : 1,
    kpis.users ? (kpis.users - kpis.accounts_with_failures) / kpis.users : 1,
    kpis.suspicious ? 0 : 1,
  ];
  return (parts.reduce((sum, part) => sum + part, 0) / parts.length) * 100;
}

function Tile({
  label,
  value,
  icon: Icon,
  tone,
  onSelect,
}: {
  label: string;
  value: number;
  icon: typeof LockKeyhole;
  tone: 'good' | 'warn' | 'bad' | 'muted';
  onSelect?: () => void;
}) {
  const toneClass = {
    good: 'bg-emerald-50 text-emerald-700',
    warn: 'bg-amber-50 text-amber-700',
    bad: 'bg-rose-50 text-rose-700',
    muted: 'bg-muted text-muted-foreground',
  }[tone];
  const content = (
    <>
      <span className={cn('grid size-9 shrink-0 place-items-center rounded-lg', toneClass)}>
        <Icon className="size-4" />
      </span>
      <span className="min-w-0 text-left">
        <span className="block text-xl font-semibold tabular-nums">
          {value.toLocaleString('en-IN')}
        </span>
        <span className="block truncate text-xs text-muted-foreground">{label}</span>
      </span>
    </>
  );
  return onSelect ? (
    <button
      type="button"
      onClick={onSelect}
      className="flex items-center gap-3 rounded-lg border p-3 transition-colors hover:bg-muted/50"
    >
      {content}
    </button>
  ) : (
    <div className="flex items-center gap-3 rounded-lg border p-3">{content}</div>
  );
}

function AccountState({ account }: { account: SecurityAccount }) {
  return (
    <div className="flex flex-wrap gap-1">
      {account.locked ? <Badge variant="destructive">Locked</Badge> : null}
      {account.suspicious ? <Badge variant="destructive">Suspicious</Badge> : null}
      {account.mfa_enrolled ? (
        <Badge variant="success">MFA on</Badge>
      ) : account.mfa_required ? (
        <Badge variant="warning">MFA missing</Badge>
      ) : (
        <Badge variant="secondary">MFA optional</Badge>
      )}
      {!account.active ? <Badge variant="secondary">Disabled</Badge> : null}
    </div>
  );
}

type PendingAction = { kind: 'reset_mfa' | 'revoke'; account: SecurityAccount } | null;

/**
 * Security for the whole dealership (AGENTS.md §54.8 §43-46): who has MFA, who is locked,
 * failed sign-ins and the accounts to act on. Every action is re-checked by the server
 * against the administrator's authority and branch scope.
 */
export function TenantSecurityPanel({ scopeKey }: { scopeKey: readonly unknown[] }) {
  const queryClient = useQueryClient();
  const [filter, setFilter] = useState<TenantSecurityFilter>('ATTENTION');
  const [search, setSearch] = useState('');
  const debouncedSearch = useDebouncedValue(search, 300);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<TablePageSize>(25);
  const [pending, setPending] = useState<PendingAction>(null);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);

  const queryKey = ['tenant-security', ...scopeKey, filter, debouncedSearch, page, pageSize];
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) =>
      fetchTenantSecurity({ filter, search: debouncedSearch, page, pageSize }, signal),
    placeholderData: keepPreviousData,
    staleTime: 60_000,
  });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['tenant-security'] });
  const report = (ok: boolean, text: string) => {
    setNotice({ ok, text });
    if (ok) void refresh();
  };
  const failure = (error: unknown) =>
    report(false, error instanceof Error ? error.message : 'The change could not be made.');

  const unlock = useMutation({
    mutationFn: (account: SecurityAccount) => unlockUserLogin(account.id),
    onSuccess: (_result, account) =>
      report(true, `${account.full_name ?? 'The user'} can sign in again.`),
    onError: failure,
  });
  const resetPassword = useMutation({
    mutationFn: (account: SecurityAccount) =>
      sendUserAccessEmail({
        userId: account.id,
        action: 'password_reset',
        mode: 'USER_ADMIN',
        requestId: crypto.randomUUID(),
      }),
    onSuccess: (_result, account) =>
      report(true, `A password reset link was emailed to ${account.email ?? 'the user'}.`),
    onError: failure,
  });

  const choose = (next: TenantSecurityFilter) => {
    setFilter(next);
    setPage(1);
  };

  if (query.isPending)
    return (
      <div className="grid gap-4 xl:grid-cols-12">
        <Skeleton className="h-[320px] min-w-0 xl:col-span-5" />
        <Skeleton className="h-[320px] min-w-0 xl:col-span-7" />
      </div>
    );
  if (query.isError)
    return (
      <ErrorState
        title="Dealership security could not be loaded"
        description={query.error.message}
        onRetry={() => void query.refetch()}
        retrying={query.isFetching}
      />
    );

  const data = query.data;
  const { kpis } = data;
  const failedTotal = data.daily.reduce((sum, day) => sum + day.password + day.mfa, 0);

  return (
    <div className="space-y-4">
      {notice ? (
        <Alert variant={notice.ok ? 'default' : 'destructive'}>
          <AlertDescription>{notice.text}</AlertDescription>
        </Alert>
      ) : null}
      <div className="grid gap-4 xl:grid-cols-12">
        <SectionCard
          title="Dealership security"
          description="Everyone you manage. Click a bar or tile to list those accounts."
          className="min-w-0 xl:col-span-5"
        >
          <div className="flex flex-col gap-5 sm:flex-row sm:items-center">
            <ScoreRing score={securityScore(kpis)} label="Security score" />
            <div className="min-w-0 flex-1 space-y-4">
              <Meter
                label="MFA on privileged accounts"
                part={kpis.privileged_mfa}
                whole={kpis.privileged}
                icon={ShieldCheck}
                tone={healthTone(kpis.privileged_mfa, kpis.privileged)}
                detail={
                  kpis.mfa_missing
                    ? `${kpis.mfa_missing} must set up an authenticator`
                    : 'Every account that needs MFA has it'
                }
                onSelect={() => choose('MFA_MISSING')}
              />
              <Meter
                label="MFA on everyone"
                part={kpis.mfa_enrolled}
                whole={kpis.users}
                icon={KeyRound}
                tone="info"
                detail="Optional for most sales and operations roles"
                onSelect={() => choose('ALL')}
              />
              <Meter
                label="Accounts with no failed sign-in today"
                part={kpis.users - kpis.accounts_with_failures}
                whole={kpis.users}
                icon={UserRoundX}
                tone={healthTone(kpis.users - kpis.accounts_with_failures, kpis.users)}
                detail={`${kpis.failed_24h} failed attempts in the last 24 hours`}
                onSelect={() => choose('FAILED')}
              />
            </div>
          </div>
          <div className="mt-5 grid grid-cols-2 gap-2 sm:grid-cols-4">
            <Tile
              label="Locked now"
              value={kpis.locked}
              icon={LockKeyhole}
              tone={kpis.locked ? 'bad' : 'good'}
              onSelect={() => choose('LOCKED')}
            />
            <Tile
              label="Suspicious"
              value={kpis.suspicious}
              icon={AlertTriangle}
              tone={kpis.suspicious ? 'bad' : 'good'}
              onSelect={() => choose('FAILED')}
            />
            <Tile label="Admin accounts" value={kpis.admin_accounts} icon={UserCog} tone="muted" />
            <Tile
              label="Signed-in devices"
              value={kpis.active_sessions}
              icon={MonitorSmartphone}
              tone="muted"
            />
          </div>
        </SectionCard>
        <SectionCard
          title="Failed sign-ins, last 14 days"
          description="Wrong passwords and wrong authenticator codes for the accounts you manage."
          className="min-w-0 xl:col-span-7"
        >
          {failedTotal ? (
            <EChart
              kind="bar"
              data={data.daily.map((day) => ({ name: day.day, value: 0 }))}
              series={[
                { name: 'Wrong password', values: data.daily.map((day) => day.password) },
                { name: 'Wrong MFA code', values: data.daily.map((day) => day.mfa) },
              ]}
              colors={['#f59e0b', '#f43f5e']}
              className="h-[300px]"
            />
          ) : (
            <EmptyState
              bare
              icon={ShieldCheck}
              title="No failed sign-ins in 14 days"
              description="Nobody you manage typed a wrong password or code."
              className="h-[300px]"
            />
          )}
        </SectionCard>
      </div>

      <SectionCard
        title="Accounts"
        description="Locked and suspicious accounts come first."
        flush
        action={
          <div className="relative w-full sm:w-64">
            <Search className="absolute top-2.5 left-2.5 size-4 text-muted-foreground" />
            <Input
              value={search}
              onChange={(event) => {
                setSearch(event.target.value);
                setPage(1);
              }}
              placeholder="Name or email"
              className="pl-8"
              aria-label="Search accounts"
            />
          </div>
        }
      >
        <div className="border-b px-4 py-3">
          <Tabs value={filter} onValueChange={(value) => choose(value as TenantSecurityFilter)}>
            <TabsList className="flex-wrap">
              {(Object.keys(filterLabels) as TenantSecurityFilter[]).map((key) => (
                <TabsTrigger key={key} value={key}>
                  {filterLabels[key]}
                  {key === 'LOCKED' && kpis.locked ? (
                    <span className="ml-1.5 text-xs text-rose-600">{kpis.locked}</span>
                  ) : null}
                  {key === 'MFA_MISSING' && kpis.mfa_missing ? (
                    <span className="ml-1.5 text-xs text-amber-600">{kpis.mfa_missing}</span>
                  ) : null}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
        </div>
        {data.rows.length ? (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b text-left text-xs font-medium tracking-wide text-muted-foreground uppercase">
                  <th className="px-4 py-2.5">User</th>
                  <th className="px-4 py-2.5">Role</th>
                  <th className="px-4 py-2.5">State</th>
                  <th className="px-4 py-2.5 text-right">Failed · 24h</th>
                  <th className="px-4 py-2.5 text-right">Devices</th>
                  <th className="px-4 py-2.5">Last sign-in</th>
                  <th className="px-4 py-2.5 text-right">Action</th>
                </tr>
              </thead>
              <tbody>
                {data.rows.map((account) => (
                  <tr key={account.id} className="border-b last:border-0">
                    <td className="px-4 py-2.5">
                      <p className="font-medium">
                        {account.full_name ?? 'Unnamed user'}
                        {account.is_self ? (
                          <span className="ml-1.5 text-xs text-muted-foreground">(you)</span>
                        ) : null}
                      </p>
                      <p className="text-xs text-muted-foreground">{account.email}</p>
                    </td>
                    <td className="px-4 py-2.5">{account.role_name ?? '—'}</td>
                    <td className="px-4 py-2.5">
                      <AccountState account={account} />
                    </td>
                    <td
                      className={cn(
                        'px-4 py-2.5 text-right tabular-nums',
                        account.failed_24h >= 5 && 'font-semibold text-rose-600',
                      )}
                    >
                      {account.failed_24h}
                    </td>
                    <td className="px-4 py-2.5 text-right tabular-nums">
                      {account.active_sessions}
                    </td>
                    <td className="px-4 py-2.5 text-muted-foreground">
                      {account.last_sign_in_at ? formatDateTime(account.last_sign_in_at) : 'Never'}
                    </td>
                    <td className="px-4 py-2.5 text-right">
                      {account.is_self ? null : (
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button
                              variant="ghost"
                              size="icon"
                              className="size-8"
                              aria-label={`Actions for ${account.full_name ?? 'user'}`}
                            >
                              <MoreHorizontal className="size-4" />
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end">
                            {account.locked ? (
                              <DropdownMenuItem onSelect={() => unlock.mutate(account)}>
                                <LockKeyhole className="size-4" /> Unlock sign-in
                              </DropdownMenuItem>
                            ) : null}
                            <DropdownMenuItem
                              disabled={!account.active || account.locked}
                              onSelect={() => resetPassword.mutate(account)}
                            >
                              <MailPlus className="size-4" /> Email a password reset
                            </DropdownMenuItem>
                            <DropdownMenuSeparator />
                            <DropdownMenuItem
                              disabled={!account.mfa_enrolled}
                              onSelect={() => setPending({ kind: 'reset_mfa', account })}
                            >
                              <ShieldOff className="size-4" /> Reset MFA
                            </DropdownMenuItem>
                            <DropdownMenuItem
                              disabled={!account.active_sessions}
                              onSelect={() => setPending({ kind: 'revoke', account })}
                            >
                              <LogOut className="size-4" /> Sign out everywhere
                            </DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <EmptyState
            bare
            icon={ShieldCheck}
            title={filter === 'ATTENTION' ? 'Nothing needs attention' : 'No accounts match'}
            description={
              filter === 'ATTENTION'
                ? 'No account is locked, missing MFA or failing to sign in.'
                : 'Try another tab or clear the search.'
            }
            className="py-10"
          />
        )}
        <TablePagination
          page={page}
          pageSize={pageSize}
          total={data.total}
          onPageChange={setPage}
          onPageSizeChange={(size) => {
            setPageSize(size);
            setPage(1);
          }}
          className="border-t px-4 py-3"
        />
      </SectionCard>

      <SectionCard
        title="Recent security activity"
        description="Locks, unlocks, MFA resets and access emails in this dealership."
      >
        {data.events.length ? (
          <ul className="divide-y">
            {data.events.map((event) => (
              <li key={event.id} className="flex items-center justify-between gap-3 py-2.5">
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium">
                    {humanizeEnum(event.action.replace(/[.]/g, '_').toUpperCase())}
                  </p>
                  <p className="text-xs text-muted-foreground">{event.actor_name ?? 'System'}</p>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  {event.result === 'FAILED' ? <Badge variant="destructive">Failed</Badge> : null}
                  <span className="text-xs text-muted-foreground">
                    {formatDateTime(event.created_at)}
                  </span>
                </div>
              </li>
            ))}
          </ul>
        ) : (
          <EmptyState bare title="No security activity yet" />
        )}
      </SectionCard>

      <ReasonDialog
        open={pending?.kind === 'reset_mfa'}
        onOpenChange={(open) => !open && setPending(null)}
        title="Reset MFA"
        description={`${pending?.account.full_name ?? 'This user'} loses their authenticator and is signed out everywhere. They set up a new one at their next sign-in.`}
        confirmLabel="Reset MFA"
        destructive
        onConfirm={async (reason) => {
          if (!pending) return;
          try {
            await resetUserMfa(pending.account.id, reason, 'USER_ADMIN');
            report(true, `MFA was reset for ${pending.account.full_name ?? 'the user'}.`);
          } catch (error) {
            failure(error);
          }
          setPending(null);
        }}
      />
      <ReasonDialog
        open={pending?.kind === 'revoke'}
        onOpenChange={(open) => !open && setPending(null)}
        title="Sign out everywhere"
        description={`Every browser and phone ${pending?.account.full_name ?? 'this user'} is signed in on loses access at its next request.`}
        confirmLabel="Sign out"
        minReason={0}
        onConfirm={async () => {
          if (!pending) return;
          try {
            const result = await revokeUserSessions(pending.account.id, 'USER_ADMIN');
            report(true, `${result.sessions_revoked} sign-ins were ended.`);
          } catch (error) {
            failure(error);
          }
          setPending(null);
        }}
      />
    </div>
  );
}
