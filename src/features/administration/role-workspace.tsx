'use client';

import { PermissionMatrix } from './permission-matrix';
import { TablePagination } from '@/components/shared/table-pagination';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { flexRender, getCoreRowModel, useReactTable, type ColumnDef } from '@tanstack/react-table';
import { Archive, Copy, MoreHorizontal, Pencil, Plus, Search, ShieldCheck } from 'lucide-react';
import { usePathname, useSearchParams } from 'next/navigation';
import { replaceQueryString } from '@/lib/navigation/replace-query-string';
import { useCallback, useMemo, useState } from 'react';
import { KpiGrid } from '@/components/shared/kpi-grid';
import { PageHeader } from '@/components/shared/page-header';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { RolesPermissionsSkeleton } from '@/components/skeletons';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Progress } from '@/components/ui/progress';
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
import type { Metric, PageSpec } from '@/lib/domain';
import { useTenantRealtimeInvalidation } from '@/lib/realtime/use-realtime-invalidation';
import { ReasonDialog } from '@/features/platform/reason-dialog';
import {
  fetchDelegablePermissions,
  fetchRoleWorkspace,
  isRoleVersionConflict,
  saveDelegatedRole,
  setCustomRoleArchived,
  type RoleAdministrationRecord,
  type RoleWorkspaceResult,
} from './role-workspace-api';
import {
  parseRoleWorkspaceQuery,
  roleFilterValues,
  toCustomRoleKey,
  toRoleWorkspaceQueryString,
  type RoleFilter,
  type RoleWorkspaceQuery,
} from './role-workspace-query';

const filterLabels: Record<RoleFilter, string> = {
  all: 'All roles',
  system: 'System presets',
  custom: 'Custom roles',
  mfa: 'MFA required',
};

function formatDate(value: string) {
  return new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeStyle: 'short' }).format(
    new Date(value),
  );
}

function toMetrics(kpis: RoleWorkspaceResult['kpis']): Metric[] {
  return [
    { label: 'Role presets', value: kpis.total_roles.toLocaleString('en-IN') },
    {
      label: 'Custom roles',
      value: kpis.custom_roles.toLocaleString('en-IN'),
      helper: 'Delegated below your ceiling',
    },
    {
      label: 'MFA roles',
      value: kpis.mfa_roles.toLocaleString('en-IN'),
      helper: 'Additional assurance required',
    },
    {
      label: 'Active assignments',
      value: kpis.assigned_users.toLocaleString('en-IN'),
      helper: 'Role-to-user assignments',
    },
  ];
}

function RoleRealtimeBridge({ organizationId }: { organizationId: string }) {
  useTenantRealtimeInvalidation(organizationId, [
    { resource: 'administration', queryKeys: [['role-administration']] },
  ]);
  return null;
}

function RoleEditorDialog({
  record,
  cloneFrom,
  authorityCeiling,
  onClose,
  onSaved,
}: {
  record: RoleAdministrationRecord | null;
  /** Start a new custom role from this one's permissions (§54.6 §24 "Clone"). */
  cloneFrom?: RoleAdministrationRecord | null;
  authorityCeiling: number;
  onClose: () => void;
  onSaved: () => void;
}) {
  const session = useWorkspaceSession();
  const [name, setName] = useState(
    record?.name ?? (cloneFrom ? `Copy of ${cloneFrom.name}`.slice(0, 100) : ''),
  );
  const [authorityLevel, setAuthorityLevel] = useState(
    record?.authority_level ??
      (cloneFrom
        ? Math.max(1, Math.min(cloneFrom.authority_level, authorityCeiling - 1))
        : Math.max(1, authorityCeiling - 100)),
  );
  const [requireMfa, setRequireMfa] = useState(
    record?.mfa_required ?? cloneFrom?.mfa_required ?? false,
  );
  const [selectedPermissions, setSelectedPermissions] = useState(
    record?.permissions ?? cloneFrom?.permissions ?? [],
  );
  const [permissionSearch, setPermissionSearch] = useState('');
  const permissions = useQuery({
    queryKey: ['delegable-role-permissions', ...workspaceQueryScope(session)],
    queryFn: fetchDelegablePermissions,
  });
  const delegableKeys = useMemo(
    () => new Set((permissions.data ?? []).map((permission) => permission.permission_key)),
    [permissions.data],
  );
  const outsideCeiling = permissions.data
    ? ((record ?? cloneFrom)?.permissions.filter((key) => !delegableKeys.has(key)) ?? [])
    : [];
  const normalizedPermissionSearch = permissionSearch.trim().toLowerCase();
  const filteredPermissions = (permissions.data ?? []).filter(
    (permission) =>
      !normalizedPermissionSearch ||
      permission.permission_key.toLowerCase().includes(normalizedPermissionSearch) ||
      permission.module.toLowerCase().includes(normalizedPermissionSearch) ||
      permission.description.toLowerCase().includes(normalizedPermissionSearch),
  );
  const roleKey = record?.role_key ?? toCustomRoleKey(name);
  const mutation = useMutation({
    mutationFn: saveDelegatedRole,
    onSuccess: () => {
      onSaved();
      onClose();
    },
  });
  const selectedDelegablePermissions = selectedPermissions.filter((key) => delegableKeys.has(key));
  const valid =
    name.trim().length >= 2 &&
    name.trim().length <= 100 &&
    !name.toLowerCase().includes('team leader') &&
    authorityLevel >= 1 &&
    authorityLevel < authorityCeiling &&
    selectedDelegablePermissions.length > 0 &&
    selectedDelegablePermissions.length <= 50;

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent size="lg">
        <DialogHeader>
          <DialogTitle>
            {record
              ? 'Edit custom role'
              : cloneFrom
                ? `Clone ${cloneFrom.name}`
                : 'Create custom role'}
          </DialogTitle>
          <DialogDescription>
            Custom authority and permissions must remain strictly below your own delegation ceiling.
            System role presets are immutable.
          </DialogDescription>
        </DialogHeader>
        <form
          className="mt-4 space-y-5"
          onSubmit={(event) => {
            event.preventDefault();
            if (!valid) return;
            mutation.mutate({
              roleId: record?.id,
              expectedUpdatedAt: record?.updated_at,
              name,
              roleKey,
              authorityLevel,
              requireMfa,
              permissionKeys: selectedDelegablePermissions,
            });
          }}
        >
          <div className="grid gap-4 sm:grid-cols-2">
            <label className="grid gap-1.5 text-sm font-medium">
              Role name
              <Input
                value={name}
                onChange={(event) => setName(event.target.value)}
                minLength={2}
                maxLength={100}
                required
                placeholder="Regional lead reviewer"
              />
            </label>
            <label className="grid gap-1.5 text-sm font-medium">
              Stable role key
              <Input value={roleKey} disabled className="font-mono text-xs" />
            </label>
            <label className="grid gap-1.5 text-sm font-medium">
              Authority level
              <Input
                type="number"
                value={authorityLevel}
                min={1}
                max={authorityCeiling - 1}
                onChange={(event) => setAuthorityLevel(Number(event.target.value))}
                required
              />
              <span className="text-xs font-normal text-muted-foreground">
                Allowed range: 1–{authorityCeiling - 1}
              </span>
            </label>
            <div className="grid gap-1.5 text-sm font-medium">
              Privileged assurance
              <Button
                type="button"
                variant={requireMfa ? 'secondary' : 'outline'}
                aria-pressed={requireMfa}
                onClick={() => setRequireMfa((current) => !current)}
              >
                <ShieldCheck className="size-4" />
                {requireMfa ? 'TOTP MFA required' : 'Require TOTP MFA'}
              </Button>
            </div>
          </div>

          {outsideCeiling.length > 0 && (
            <Alert>
              <AlertTitle>Existing permissions outside your ceiling</AlertTitle>
              <AlertDescription>
                Saving leaves out these keys you cannot grant: {outsideCeiling.join(', ')}.
              </AlertDescription>
            </Alert>
          )}

          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="text-sm font-medium" htmlFor="role-permission-search">
                Permissions ({selectedDelegablePermissions.length}/50)
              </label>
              <Input
                id="role-permission-search"
                value={permissionSearch}
                onChange={(event) => setPermissionSearch(event.target.value)}
                className="h-8 w-full sm:w-60"
                maxLength={80}
                placeholder="Filter your permission ceiling"
              />
            </div>
            {permissions.data && permissions.data.length > 0 && (
              <PermissionMatrix
                permissions={permissions.data}
                selected={selectedDelegablePermissions}
                limitReached={selectedDelegablePermissions.length >= 50}
                onChange={setSelectedPermissions}
              />
            )}
            <div className="max-h-72 space-y-2 overflow-y-auto rounded-lg border p-3">
              {permissions.isPending && (
                <p className="text-sm text-muted-foreground">Loading delegable permissions…</p>
              )}
              {permissions.isError && (
                <p className="text-sm text-destructive">Permission catalog is unavailable.</p>
              )}
              {filteredPermissions.map((permission) => {
                const selected = selectedPermissions.includes(permission.permission_key);
                const atLimit = selectedDelegablePermissions.length >= 50 && !selected;
                return (
                  <Button
                    key={permission.permission_key}
                    type="button"
                    variant={selected ? 'secondary' : 'outline'}
                    className="h-auto w-full flex-col items-stretch whitespace-normal p-3 text-left"
                    disabled={atLimit}
                    aria-pressed={selected}
                    onClick={() =>
                      setSelectedPermissions((current) =>
                        selected
                          ? current.filter((key) => key !== permission.permission_key)
                          : [...current, permission.permission_key],
                      )
                    }
                  >
                    <span className="flex items-center justify-between gap-2">
                      <span className="font-medium">{permission.permission_key}</span>
                      <Badge variant="outline">{permission.module}</Badge>
                    </span>
                    <span className="mt-1 text-xs text-muted-foreground">
                      {permission.description}
                    </span>
                  </Button>
                );
              })}
            </div>
          </div>

          {mutation.isError && (
            <Alert variant="destructive">
              <AlertTitle>
                {isRoleVersionConflict(mutation.error)
                  ? 'This role changed in another session'
                  : 'Role not saved'}
              </AlertTitle>
              <AlertDescription>
                {isRoleVersionConflict(mutation.error)
                  ? 'Close this dialog, refresh the role list, and review the latest values.'
                  : 'Review your authority level and permission ceiling, then try again.'}
              </AlertDescription>
            </Alert>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={!valid || mutation.isPending || permissions.isError}>
              {mutation.isPending ? 'Saving…' : 'Save custom role'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function RoleTable({
  data,
  query,
  isFetching,
  onQueryChange,
  onEdit,
  onClone,
  onArchive,
}: {
  data: RoleWorkspaceResult;
  query: RoleWorkspaceQuery;
  isFetching: boolean;
  onQueryChange: (next: Partial<RoleWorkspaceQuery>) => void;
  onEdit: (record: RoleAdministrationRecord) => void;
  onClone: (record: RoleAdministrationRecord) => void;
  onArchive: (record: RoleAdministrationRecord) => void;
}) {
  const mostPermissions = Math.max(1, ...data.records.map((record) => record.permissions.length));
  const columns = useMemo<ColumnDef<RoleAdministrationRecord>[]>(
    () => [
      {
        accessorKey: 'name',
        header: 'Role',
        cell: ({ row }) => (
          <div>
            <p className="font-medium">{row.original.name}</p>
            <p className="font-mono text-xs text-muted-foreground">{row.original.role_key}</p>
          </div>
        ),
      },
      {
        accessorKey: 'authority_level',
        header: 'Authority',
        cell: ({ row }) => row.original.authority_level.toLocaleString('en-IN'),
      },
      {
        id: 'type',
        header: 'Type',
        cell: ({ row }) => (
          <div className="flex flex-wrap gap-1">
            <Badge variant={row.original.system_role ? 'secondary' : 'outline'}>
              {row.original.system_role ? 'System preset' : 'Custom'}
            </Badge>
            {row.original.archived ? <Badge variant="destructive">Archived</Badge> : null}
          </div>
        ),
      },
      {
        id: 'permissions',
        header: 'Permissions',
        cell: ({ row }) => (
          <div className="w-[220px] space-y-1" title={row.original.permissions.join(', ')}>
            <div className="flex items-center gap-2">
              <div className="min-w-0 flex-1">
                <Progress
                  value={(row.original.permissions.length / mostPermissions) * 100}
                  className="h-1.5"
                  indicatorClassName={row.original.system_role ? 'bg-slate-400' : 'bg-primary'}
                  aria-label={`${row.original.name} permissions`}
                />
              </div>
              <span className="w-8 text-right text-xs font-medium tabular-nums">
                {row.original.permissions.length}
              </span>
            </div>
            <p className="truncate text-xs text-muted-foreground">
              {[...new Set(row.original.permissions.map((key) => key.split('.')[0]))]
                .slice(0, 4)
                .join(' · ') || 'No permissions'}
            </p>
          </div>
        ),
      },
      {
        accessorKey: 'assigned_users',
        header: 'Users',
      },
      {
        accessorKey: 'mfa_required',
        header: 'MFA',
        cell: ({ row }) => (
          <Badge variant={row.original.mfa_required ? 'success' : 'outline'}>
            {row.original.mfa_required ? 'Required' : 'Policy default'}
          </Badge>
        ),
      },
      {
        accessorKey: 'updated_at',
        header: 'Updated',
        cell: ({ row }) => (
          <span className="whitespace-nowrap text-xs text-muted-foreground">
            {formatDate(row.original.updated_at)}
          </span>
        ),
      },
      {
        id: 'actions',
        header: 'Action',
        cell: ({ row }) => (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                size="icon"
                variant="ghost"
                className="size-8"
                aria-label={`Actions for ${row.original.name}`}
              >
                <MoreHorizontal className="size-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-52">
              {row.original.can_edit && !row.original.archived ? (
                <DropdownMenuItem onSelect={() => onEdit(row.original)}>
                  <Pencil className="size-4" /> Edit permissions
                </DropdownMenuItem>
              ) : null}
              <DropdownMenuItem onSelect={() => onClone(row.original)}>
                <Copy className="size-4" /> Clone as custom role
              </DropdownMenuItem>
              {row.original.can_edit && !row.original.system_role ? (
                <DropdownMenuItem onSelect={() => onArchive(row.original)}>
                  <Archive className="size-4" />
                  {row.original.archived ? 'Restore role' : 'Archive role'}
                </DropdownMenuItem>
              ) : null}
            </DropdownMenuContent>
          </DropdownMenu>
        ),
      },
    ],
    [mostPermissions, onArchive, onClone, onEdit],
  );
  // TanStack Table returns an imperative model; React Compiler intentionally skips this hook.
  // eslint-disable-next-line react-hooks/incompatible-library
  const table = useReactTable({
    data: data.records,
    columns,
    getCoreRowModel: getCoreRowModel(),
    manualPagination: true,
    manualSorting: true,
    rowCount: data.total,
  });

  return (
    <Card className="overflow-hidden shadow-none">
      <CardHeader className="border-b p-4">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
          <div className="relative w-full lg:max-w-sm">
            <Search className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={query.search}
              onChange={(event) => onQueryChange({ search: event.target.value, page: 1 })}
              className="pl-9"
              maxLength={100}
              placeholder="Search this role catalog"
            />
          </div>
          <div className="flex flex-wrap gap-2">
            <Select
              value={query.filter}
              onValueChange={(value) => onQueryChange({ filter: value as RoleFilter, page: 1 })}
            >
              <SelectTrigger className="w-[170px]">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {roleFilterValues.map((filter) => (
                  <SelectItem key={filter} value={filter}>
                    {filterLabels[filter]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select
              value={query.sort}
              onValueChange={(value) =>
                onQueryChange({ sort: value as RoleWorkspaceQuery['sort'], page: 1 })
              }
            >
              <SelectTrigger className="w-[170px]">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="authority_desc">Highest authority</SelectItem>
                <SelectItem value="name_asc">Role A–Z</SelectItem>
                <SelectItem value="created_desc">Newest custom</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </div>
      </CardHeader>
      <CardContent className="p-0">
        <div className={isFetching ? 'overflow-x-auto opacity-60' : 'overflow-x-auto'}>
          <Table>
            <TableHeader>
              {table.getHeaderGroups().map((group) => (
                <TableRow key={group.id}>
                  {group.headers.map((header) => (
                    <TableHead key={header.id} className="whitespace-nowrap">
                      {header.isPlaceholder
                        ? null
                        : flexRender(header.column.columnDef.header, header.getContext())}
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
                      <TableCell key={cell.id}>
                        {flexRender(cell.column.columnDef.cell, cell.getContext())}
                      </TableCell>
                    ))}
                  </TableRow>
                ))
              ) : (
                <TableRow>
                  <TableCell colSpan={columns.length} className="h-36 text-center">
                    <p className="font-medium">No role matches this view</p>
                    <p className="mt-1 text-xs text-muted-foreground">
                      Change the page-local search or role filter.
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
          total={data.total}
          onPageChange={(page) => onQueryChange({ page })}
          onPageSizeChange={(pageSize) => onQueryChange({ pageSize, page: 1 })}
        />
      </CardContent>
    </Card>
  );
}

export function RoleWorkspace({ spec }: { spec: PageSpec }) {
  const session = useWorkspaceSession();
  const pathname = usePathname();
  const searchParameters = useSearchParams();
  const queryClient = useQueryClient();
  const [query, setQuery] = useState<RoleWorkspaceQuery>(() =>
    parseRoleWorkspaceQuery(searchParameters),
  );
  const [editorOpen, setEditorOpen] = useState(false);
  const [editRecord, setEditRecord] = useState<RoleAdministrationRecord | null>(null);
  const [cloneRecord, setCloneRecord] = useState<RoleAdministrationRecord | null>(null);
  const [archiveRecord, setArchiveRecord] = useState<RoleAdministrationRecord | null>(null);
  const [archiveError, setArchiveError] = useState<string | null>(null);
  const [savedMessage, setSavedMessage] = useState<string | null>(null);
  const debouncedSearch = useDebouncedValue(query.search, 300);
  const effectiveQuery = useMemo(
    () => ({ ...query, search: debouncedSearch }),
    [debouncedSearch, query],
  );
  const workspace = useQuery({
    queryKey: ['role-administration', ...workspaceQueryScope(session), effectiveQuery],
    queryFn: () => fetchRoleWorkspace(effectiveQuery),
    placeholderData: keepPreviousData,
  });
  const changeQuery = useCallback(
    (next: Partial<RoleWorkspaceQuery>) => {
      setQuery((current) => {
        const updated = { ...current, ...next };
        replaceQueryString(pathname, toRoleWorkspaceQueryString(updated));
        return updated;
      });
    },
    [pathname],
  );
  const refresh = useCallback(() => {
    setSavedMessage('Custom role saved');
    void queryClient.invalidateQueries({ queryKey: ['role-administration'] });
    void queryClient.invalidateQueries({ queryKey: ['delegable-role-permissions'] });
  }, [queryClient]);

  if (workspace.isPending) return <RolesPermissionsSkeleton />;
  if (workspace.isError || !workspace.data || !workspace.data.viewer.can_manage)
    return (
      <div className="space-y-6">
        <PageHeader spec={{ ...spec, primaryAction: undefined }} />
        <Card className="shadow-none">
          <CardContent className="p-8 text-center">
            <p className="font-semibold">Role administration is unavailable</p>
            <p className="mt-2 text-sm text-muted-foreground">
              A current MFA session and role.manage authority are required.
            </p>
          </CardContent>
        </Card>
      </div>
    );

  return (
    <div className="mx-auto w-full space-y-5">
      <RoleRealtimeBridge organizationId={workspace.data.viewer.organization_id} />
      <PageHeader
        spec={{ ...spec, primaryAction: undefined }}
        actions={
          <>
            <div className="shrink-0">
              <Button
                onClick={() => {
                  setEditRecord(null);
                  setEditorOpen(true);
                }}
              >
                <Plus className="size-4" />
                Create custom role
              </Button>
            </div>
          </>
        }
      />
      {savedMessage && (
        <Alert variant="success">
          <AlertTitle>{savedMessage}</AlertTitle>
          <AlertDescription>
            The role catalog and eligible user options are refreshing.
          </AlertDescription>
        </Alert>
      )}
      <KpiGrid metrics={toMetrics(workspace.data.kpis)} />
      <RoleTable
        data={workspace.data}
        query={query}
        isFetching={workspace.isFetching}
        onQueryChange={changeQuery}
        onEdit={(record) => {
          setCloneRecord(null);
          setEditRecord(record);
          setEditorOpen(true);
        }}
        onClone={(record) => {
          setEditRecord(null);
          setCloneRecord(record);
          setEditorOpen(true);
        }}
        onArchive={(record) => {
          setArchiveError(null);
          setArchiveRecord(record);
        }}
      />
      {archiveRecord ? (
        <ReasonDialog
          open
          onOpenChange={(open) => !open && setArchiveRecord(null)}
          title={archiveRecord.archived ? 'Restore role' : 'Archive role'}
          description={
            archiveRecord.archived
              ? `${archiveRecord.name} can be given to users again.`
              : `${archiveRecord.name} keeps its history and permissions but can no longer be given to anyone. Only a role nobody holds can be archived.`
          }
          confirmLabel={archiveRecord.archived ? 'Restore role' : 'Archive role'}
          destructive={!archiveRecord.archived}
          error={archiveError}
          onConfirm={async (reason) => {
            try {
              await setCustomRoleArchived({
                roleId: archiveRecord.id,
                archived: !archiveRecord.archived,
                reason,
              });
              setArchiveRecord(null);
              setSavedMessage(archiveRecord.archived ? 'Role restored' : 'Role archived');
              void queryClient.invalidateQueries({ queryKey: ['role-administration'] });
              void queryClient.invalidateQueries({
                queryKey: ['tenant-user-administration-options'],
              });
            } catch (caught) {
              setArchiveError(
                caught instanceof Error ? caught.message : 'The role could not be changed.',
              );
            }
          }}
        />
      ) : null}
      {editorOpen && (
        <RoleEditorDialog
          key={editRecord?.id ?? (cloneRecord ? `clone-${cloneRecord.id}` : 'new-role')}
          record={editRecord}
          cloneFrom={cloneRecord}
          authorityCeiling={workspace.data.viewer.authority_ceiling}
          onClose={() => {
            setEditorOpen(false);
            setEditRecord(null);
            setCloneRecord(null);
          }}
          onSaved={refresh}
        />
      )}
    </div>
  );
}
