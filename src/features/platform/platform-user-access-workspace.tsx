'use client';

import { TablePagination } from '@/components/shared/table-pagination';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { SectionCard } from '@/components/shared/section-card';
import { UnderlineTabs } from '@/components/shared/underline-tabs';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Building2, KeyRound, Search, ShieldCheck, UsersRound, X } from 'lucide-react';
import { useState } from 'react';
import { KpiGrid } from '@/components/shared/kpi-grid';
import { PlatformUserAccessSkeleton } from '@/components/skeletons';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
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
import { useDebouncedValue } from '@/hooks/use-debounced-value';
import { fetchPlatformUserAccess } from './platform-user-access-api';

/** Every dealership's users, read-only: who exists where. Managed by each Client Admin. */
export function DealershipUserDirectory() {
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState<'ALL' | 'ACTIVE' | 'INACTIVE'>('ALL');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<25 | 50 | 100>(25);
  const debouncedSearch = useDebouncedValue(search, 300);
  const query = useQuery({
    queryKey: ['platform-user-access', debouncedSearch, status, page, pageSize],
    queryFn: ({ signal }) =>
      fetchPlatformUserAccess({ search: debouncedSearch, status, page, pageSize }, signal),
    placeholderData: keepPreviousData,
    staleTime: 60_000,
  });
  if (query.isPending) return <PlatformUserAccessSkeleton />;
  if (query.isError || !query.data)
    return (
      <ErrorState
        title="Dealership users are unavailable"
        description="Try again. If it keeps failing, sign out and in again."
        onRetry={() => void query.refetch()}
      />
    );
  const data = query.data;
  return (
    <div className="space-y-5">
      <KpiGrid
        className="xl:grid-cols-4"
        metrics={[
          {
            label: 'Users',
            value: data.kpis.total.toLocaleString('en-IN'),
            helper: 'Filtered platform view',
            icon: UsersRound,
            tone: 'blue',
          },
          {
            label: 'Active',
            value: data.kpis.active.toLocaleString('en-IN'),
            helper: 'Current active profiles',
            icon: ShieldCheck,
            tone: 'emerald',
          },
          {
            label: 'Needs the code',
            value: data.kpis.mfa_required.toLocaleString('en-IN'),
            helper: 'Profile policy flag',
            icon: KeyRound,
            tone: 'amber',
          },
          {
            label: 'Organizations',
            value: data.kpis.organizations.toLocaleString('en-IN'),
            helper: 'Dealerships with matching users',
            icon: Building2,
            tone: 'violet',
          },
        ]}
      />
      <UnderlineTabs
        ariaLabel="Filter dealership users by status"
        value={status}
        onValueChange={(value) => {
          setStatus(value as typeof status);
          setPage(1);
        }}
        tabs={[
          { value: 'ALL', label: 'All users' },
          { value: 'ACTIVE', label: 'Active' },
          { value: 'INACTIVE', label: 'Inactive' },
        ]}
      />
      <SectionCard
        title="Dealership user directory"
        description="Read-only across dealerships; users are managed by each dealership Client Admin."
        flush
        action={
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative w-64 max-w-full">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                className="h-8 pl-8 pr-7 text-xs"
                value={search}
                onChange={(event) => {
                  setSearch(event.target.value);
                  setPage(1);
                }}
                maxLength={160}
                placeholder="Name, email, dealership…"
              />
              {search ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="absolute right-1 top-1/2 size-6 -translate-y-1/2 text-muted-foreground"
                  onClick={() => {
                    setSearch('');
                    setPage(1);
                  }}
                  aria-label="Clear user search"
                >
                  <X className="size-3.5" />
                </Button>
              ) : null}
            </div>
            <Select
              value={String(pageSize)}
              onValueChange={(value) => {
                setPageSize(Number(value) as typeof pageSize);
                setPage(1);
              }}
            >
              <SelectTrigger className="h-8 w-24 text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {[25, 50, 100].map((size) => (
                  <SelectItem key={size} value={String(size)}>
                    {size} rows
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {search || status !== 'ALL' ? (
              <Button
                variant="ghost"
                size="sm"
                className="h-8 px-2 text-xs"
                onClick={() => {
                  setSearch('');
                  setStatus('ALL');
                  setPage(1);
                }}
              >
                Clear filters
              </Button>
            ) : null}
          </div>
        }
      >
        <div className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>User</TableHead>
                <TableHead>Organization</TableHead>
                <TableHead>Roles & scope</TableHead>
                <TableHead className="text-right">Branch access</TableHead>
                <TableHead>Authenticator</TableHead>
                <TableHead>Status</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.records.map((user) => (
                <TableRow key={user.id} className="hover:bg-slate-50/70">
                  <TableCell>
                    <p className="font-medium text-heading">{user.full_name}</p>
                    <p className="text-xs text-muted-foreground">{user.email}</p>
                  </TableCell>
                  <TableCell>{user.organization_name}</TableCell>
                  <TableCell className="max-w-72">
                    <div className="flex flex-wrap gap-1">
                      {user.roles.map((role) => (
                        <Badge key={`${role.key}:${role.scope}`} variant="outline">
                          {role.name} · {role.scope.replaceAll('_', ' ')}
                        </Badge>
                      ))}
                      {!user.roles.length ? (
                        <span className="text-xs text-muted-foreground">No active role</span>
                      ) : null}
                    </div>
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {user.branch_count || '—'}
                  </TableCell>
                  <TableCell>
                    <Badge variant={user.mfa_required ? 'success' : 'outline'}>
                      {user.mfa_required ? 'Required' : 'Optional'}
                    </Badge>
                  </TableCell>
                  <TableCell>
                    <Badge variant={user.active ? 'success' : 'secondary'}>
                      {user.active ? 'Active' : 'Inactive'}
                    </Badge>
                  </TableCell>
                </TableRow>
              ))}
              {!data.records.length ? (
                <TableRow>
                  <TableCell colSpan={6} className="p-6">
                    <EmptyState
                      bare
                      title="No users match these filters"
                      description="Clear your search or switch status tab to see all users."
                      action={
                        search || status !== 'ALL' ? (
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => {
                              setSearch('');
                              setStatus('ALL');
                              setPage(1);
                            }}
                          >
                            Clear filters
                          </Button>
                        ) : undefined
                      }
                    />
                  </TableCell>
                </TableRow>
              ) : null}
            </TableBody>
          </Table>
        </div>
        <TablePagination
          page={page}
          pageSize={pageSize}
          total={data.total}
          onPageChange={setPage}
          onPageSizeChange={(size) => {
            setPageSize(size);
            setPage(1);
          }}
        />
      </SectionCard>
    </div>
  );
}
