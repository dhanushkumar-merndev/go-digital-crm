'use client';

import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { flexRender, getCoreRowModel, useReactTable, type ColumnDef } from '@tanstack/react-table';
import {
  Building2,
  KeyRound,
  Lock,
  LockOpen,
  MailPlus,
  MoreHorizontal,
  Search,
  ShieldCheck,
  UserRound,
  UsersRound,
} from 'lucide-react';
import Link from 'next/link';
import { usePathname, useSearchParams } from 'next/navigation';
import { useCallback, useMemo, useState } from 'react';
import { KpiGrid } from '@/components/shared/kpi-grid';
import { PagePictures } from './page-pictures';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { ErrorState } from '@/components/shared/page-states';
import { StatusBadge } from '@/components/shared/status-badge';
import { TablePagination } from '@/components/shared/table-pagination';
import { DealershipWorkspaceSkeleton } from '@/components/skeletons';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader } from '@/components/ui/card';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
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
import { toast } from '@/components/ui/toast';
import { useDebouncedValue } from '@/hooks/use-debounced-value';
import type { Metric, PageSpec } from '@/lib/domain';
import { replaceQueryString } from '@/lib/navigation/replace-query-string';
import {
  fetchBusinessOwners,
  ownerAccountLabels,
  ownerAccountStatuses,
  ownerActionErrorMessages,
  parseBusinessOwnerQuery,
  runOwnerEmailAction,
  setUserLock,
  toBusinessOwnerQueryString,
  type BusinessOwnerPage,
  type BusinessOwnerQuery,
  type BusinessOwnerRecord,
  type OwnerAccountFilter,
} from './business-owner-api';
import { platformErrorText, ReasonDialog } from './reason-dialog';

const dateTime = new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeStyle: 'short' });

const accountBadge: Record<BusinessOwnerRecord['account_status'], string> = {
  ACTIVE: 'ACTIVE',
  INVITED: 'PENDING',
  LOCKED: 'LOCKED',
  DISABLED: 'DISABLED',
  MISSING: 'MISSING',
};

export function OwnerAccountBadge({
  status,
  temporarilyLocked,
}: {
  status: BusinessOwnerRecord['account_status'];
  temporarilyLocked?: boolean;
}) {
  return (
    <div className="flex flex-wrap items-center gap-1">
      <StatusBadge value={accountBadge[status]} />
      {temporarilyLocked ? (
        <Badge variant="warning" title="Too many failed sign-ins; unlocks automatically">
          Sign-in paused
        </Badge>
      ) : null}
    </div>
  );
}

function toMetrics(kpis: BusinessOwnerPage['kpis']): Metric[] {
  const format = (value: number) => value.toLocaleString('en-IN');
  const mfaShare = kpis.total ? Math.round((kpis.mfa_enrolled / kpis.total) * 100) : 0;
  return [
    {
      label: 'Business Owners',
      value: format(kpis.total),
      helper: 'Across every dealership',
      icon: UsersRound,
      tone: 'bg-blue-50 text-blue-700',
    },
    {
      label: 'Active',
      value: format(kpis.active),
      helper: `${format(kpis.invited)} invite pending`,
      icon: UserRound,
      tone: 'bg-emerald-50 text-emerald-700',
      href: '/super-admin/business-owners?account=INVITED',
    },
    {
      label: 'Authenticator code set up',
      value: format(kpis.mfa_enrolled),
      helper: `${mfaShare}% of owners`,
      icon: ShieldCheck,
      tone: 'bg-indigo-50 text-indigo-700',
      href: '/super-admin/business-owners?account=MFA_MISSING',
    },
    {
      label: 'Locked',
      value: format(kpis.locked),
      helper: 'Locked by an admin or after failed sign-ins',
      icon: Lock,
      tone: 'bg-rose-50 text-rose-700',
      href: '/super-admin/business-owners?account=LOCKED',
    },
  ];
}

type OwnerTarget = Pick<BusinessOwnerRecord, 'id' | 'full_name' | 'email'>;

/**
 * Resend invite, password reset and lock/unlock for one owner, shared by the list and the
 * detail page. Returns the menu items' handlers and the dialog to render once.
 */
export function useOwnerActions() {
  const queryClient = useQueryClient();
  const [lockTarget, setLockTarget] = useState<{ owner: OwnerTarget; locked: boolean } | null>(
    null,
  );
  const [lockError, setLockError] = useState<string | null>(null);
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['platform-business-owners'] });
    void queryClient.invalidateQueries({ queryKey: ['platform-business-owner-detail'] });
  };
  const email = useMutation({
    mutationFn: runOwnerEmailAction,
    onSuccess: (_, input) => {
      toast.add({
        type: 'success',
        title: input.action === 'resend_invite' ? 'Invite sent again' : 'Password reset sent',
        description: 'The link expires after use or within the configured window.',
      });
      refresh();
    },
    onError: (error) =>
      toast.add({
        type: 'error',
        title: 'Email not sent',
        description: platformErrorText(error, ownerActionErrorMessages),
      }),
  });
  const dialog = (
    <ReasonDialog
      open={Boolean(lockTarget)}
      onOpenChange={(open) => {
        if (!open) {
          setLockTarget(null);
          setLockError(null);
        }
      }}
      title={lockTarget?.locked ? 'Lock account' : 'Unlock account'}
      description={
        lockTarget?.locked ? (
          <>
            <span className="font-medium text-foreground">{lockTarget.owner.full_name}</span> is
            signed out everywhere and cannot sign in until unlocked. The dealership keeps working.
          </>
        ) : (
          <>
            <span className="font-medium text-foreground">{lockTarget?.owner.full_name}</span> can
            sign in again. Failed-sign-in pauses are cleared too.
          </>
        )
      }
      confirmLabel={lockTarget?.locked ? 'Lock account' : 'Unlock account'}
      destructive={lockTarget?.locked}
      error={lockError}
      onConfirm={async (reason) => {
        if (!lockTarget) return;
        try {
          const result = await setUserLock({
            userId: lockTarget.owner.id,
            locked: lockTarget.locked,
            reason,
          });
          toast.add({
            type: 'success',
            title: result.locked ? 'Account locked' : 'Account unlocked',
            description: result.ended_sessions
              ? `${result.ended_sessions} session(s) ended.`
              : undefined,
          });
          setLockTarget(null);
          setLockError(null);
          refresh();
        } catch (error) {
          setLockError(platformErrorText(error, ownerActionErrorMessages));
        }
      }}
    />
  );
  return {
    pending: email.isPending,
    resendInvite: (owner: OwnerTarget) =>
      email.mutate({ userId: owner.id, action: 'resend_invite' }),
    sendReset: (owner: OwnerTarget) => email.mutate({ userId: owner.id, action: 'password_reset' }),
    lock: (owner: OwnerTarget) => setLockTarget({ owner, locked: true }),
    unlock: (owner: OwnerTarget) => setLockTarget({ owner, locked: false }),
    dialog,
  };
}

type OwnerActions = ReturnType<typeof useOwnerActions>;

function RowActions({ owner, actions }: { owner: BusinessOwnerRecord; actions: OwnerActions }) {
  const locked = owner.account_status === 'LOCKED';
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button size="icon" variant="ghost" aria-label={`Actions for ${owner.full_name}`}>
          <MoreHorizontal className="size-4" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-56">
        <DropdownMenuItem asChild>
          <Link href={`/super-admin/business-owners/${owner.id}`}>
            <UserRound className="size-4" />
            Open owner
          </Link>
        </DropdownMenuItem>
        <DropdownMenuItem asChild>
          <Link href={`/super-admin/dealerships/${owner.organization_id}`}>
            <Building2 className="size-4" />
            Open dealership
          </Link>
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        {owner.account_status === 'INVITED' ? (
          <DropdownMenuItem disabled={actions.pending} onSelect={() => actions.resendInvite(owner)}>
            <MailPlus className="size-4" />
            Resend invite
          </DropdownMenuItem>
        ) : (
          <DropdownMenuItem
            disabled={actions.pending || locked}
            onSelect={() => actions.sendReset(owner)}
          >
            <KeyRound className="size-4" />
            Send password reset
          </DropdownMenuItem>
        )}
        {locked ? (
          <DropdownMenuItem onSelect={() => actions.unlock(owner)}>
            <LockOpen className="size-4" />
            Unlock
          </DropdownMenuItem>
        ) : (
          <DropdownMenuItem
            className="text-destructive focus:text-destructive"
            onSelect={() => actions.lock(owner)}
          >
            <Lock className="size-4" />
            Lock account
          </DropdownMenuItem>
        )}
        {owner.temporarily_locked && !locked ? (
          <DropdownMenuItem onSelect={() => actions.unlock(owner)}>
            <LockOpen className="size-4" />
            Clear sign-in pause
          </DropdownMenuItem>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function BusinessOwnerWorkspace({ spec }: { spec: PageSpec }) {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const [query, setQuery] = useState<BusinessOwnerQuery>(() =>
    parseBusinessOwnerQuery(searchParams),
  );
  const debouncedSearch = useDebouncedValue(query.search, 300);
  const requestQuery = useMemo(
    () => ({ ...query, search: debouncedSearch }),
    [debouncedSearch, query],
  );
  const owners = useQuery({
    queryKey: ['platform-business-owners', requestQuery],
    queryFn: ({ signal }) => fetchBusinessOwners(requestQuery, signal),
    placeholderData: keepPreviousData,
  });
  const actions = useOwnerActions();
  const changeQuery = useCallback(
    (next: Partial<BusinessOwnerQuery>) => {
      const updated = { ...query, ...next };
      setQuery(updated);
      replaceQueryString(pathname, toBusinessOwnerQueryString(updated));
    },
    [pathname, query],
  );
  const columns = useMemo<ColumnDef<BusinessOwnerRecord>[]>(
    () => [
      {
        id: 'owner',
        header: 'Business Owner',
        cell: ({ row }) => (
          <div className="min-w-44">
            <Link
              className="font-medium text-blue-700 hover:underline"
              href={`/super-admin/business-owners/${row.original.id}`}
            >
              {row.original.full_name}
            </Link>
            <p className="text-xs text-muted-foreground">{row.original.email}</p>
          </div>
        ),
      },
      {
        id: 'phone',
        header: 'Phone',
        cell: ({ row }) => row.original.phone ?? '—',
      },
      {
        id: 'dealership',
        header: 'Dealership',
        cell: ({ row }) => (
          <div>
            <Link
              className="hover:underline"
              href={`/super-admin/dealerships/${row.original.organization_id}`}
            >
              {row.original.organization_name}
            </Link>
            {row.original.primary_owner ? (
              <p className="text-xs text-muted-foreground">Primary owner</p>
            ) : null}
          </div>
        ),
      },
      {
        id: 'mfa',
        header: 'MFA',
        cell: ({ row }) =>
          row.original.mfa_enrolled ? (
            <Badge variant="success">Enrolled</Badge>
          ) : (
            <Badge variant="warning">Not enrolled</Badge>
          ),
      },
      {
        id: 'last_login',
        header: 'Last sign-in',
        cell: ({ row }) => (
          <span className="text-xs text-muted-foreground">
            {row.original.last_sign_in_at
              ? dateTime.format(new Date(row.original.last_sign_in_at))
              : 'Never'}
          </span>
        ),
      },
      {
        id: 'account',
        header: 'Account',
        cell: ({ row }) => (
          <OwnerAccountBadge
            status={row.original.account_status}
            temporarilyLocked={row.original.temporarily_locked}
          />
        ),
      },
      {
        id: 'tenant',
        header: 'Dealership',
        cell: ({ row }) => <StatusBadge value={row.original.tenant_status} />,
      },
      {
        id: 'action',
        header: () => <span className="sr-only">Actions</span>,
        cell: ({ row }) => <RowActions owner={row.original} actions={actions} />,
      },
    ],
    [actions],
  );
  // eslint-disable-next-line react-hooks/incompatible-library
  const table = useReactTable({
    data: owners.data?.rows ?? [],
    columns,
    getRowId: (row) => `${row.id}:${row.organization_id}`,
    getCoreRowModel: getCoreRowModel(),
    manualPagination: true,
    rowCount: owners.data?.total ?? 0,
  });

  if (owners.isPending) return <DealershipWorkspaceSkeleton />;
  if (owners.isError || !owners.data)
    return (
      <PageShell>
        <PageHeader spec={{ ...spec, primaryAction: undefined }} />
        <ErrorState
          title="Business Owners could not be loaded"
          description="Try again. If it keeps failing, sign out and in again."
          onRetry={() => void owners.refetch()}
        />
      </PageShell>
    );

  return (
    <PageShell>
      <PageHeader
        spec={{ ...spec, primaryAction: undefined }}
        description="The person behind each dealership. New owners are created with their dealership; you never see their password."
      />
      <KpiGrid metrics={toMetrics(owners.data.kpis)} />
      <PagePictures page="owners" />
      <Card className="overflow-hidden shadow-none">
        <CardHeader className="border-b p-4">
          <div className="flex flex-col gap-3 lg:flex-row lg:items-center">
            <div className="relative min-w-0 flex-1 lg:max-w-sm">
              <Search className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={query.search}
                onChange={(event) => changeQuery({ search: event.target.value, page: 1 })}
                className="pl-9"
                placeholder="Search name, email, phone or dealership…"
                aria-label="Search Business Owners"
              />
            </div>
            <div className="flex flex-wrap gap-2">
              <Select
                value={query.account}
                onValueChange={(value) =>
                  changeQuery({ account: value as OwnerAccountFilter, page: 1 })
                }
              >
                <SelectTrigger className="w-[180px]" aria-label="Account status">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {ownerAccountStatuses.map((status) => (
                    <SelectItem key={status} value={status}>
                      {ownerAccountLabels[status]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Select
                value={String(query.pageSize)}
                onValueChange={(value) =>
                  changeQuery({
                    pageSize: Number(value) as BusinessOwnerQuery['pageSize'],
                    page: 1,
                  })
                }
              >
                <SelectTrigger className="w-[105px]" aria-label="Rows per page">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="25">25 rows</SelectItem>
                  <SelectItem value="50">50 rows</SelectItem>
                  <SelectItem value="100">100 rows</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>
        </CardHeader>
        <CardContent className="p-0">
          <div className={owners.isFetching ? 'overflow-x-auto opacity-65' : 'overflow-x-auto'}>
            <Table>
              <TableHeader>
                {table.getHeaderGroups().map((group) => (
                  <TableRow key={group.id}>
                    {group.headers.map((header) => (
                      <TableHead key={header.id} className="whitespace-nowrap">
                        {flexRender(header.column.columnDef.header, header.getContext())}
                      </TableHead>
                    ))}
                  </TableRow>
                ))}
              </TableHeader>
              <TableBody>
                {table.getRowModel().rows.length ? (
                  table.getRowModel().rows.map((row) => (
                    <TableRow key={row.id}>
                      {row.getVisibleCells().map((cell) => (
                        <TableCell key={cell.id} className="whitespace-nowrap">
                          {flexRender(cell.column.columnDef.cell, cell.getContext())}
                        </TableCell>
                      ))}
                    </TableRow>
                  ))
                ) : (
                  <TableRow>
                    <TableCell colSpan={columns.length} className="h-40 text-center">
                      <p className="font-medium">No Business Owners match this view</p>
                      <p className="mt-1 text-xs text-muted-foreground">
                        Owners are created from Dealerships → Create dealership.
                      </p>
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </div>
          <TablePagination
            page={query.page}
            pageSize={query.pageSize}
            total={owners.data.total}
            onPageChange={(page) => changeQuery({ page })}
          />
        </CardContent>
      </Card>
      {actions.dialog}
    </PageShell>
  );
}
