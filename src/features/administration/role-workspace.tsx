'use client';

import { PermissionMatrix } from './permission-matrix';
import { TablePagination } from '@/components/shared/table-pagination';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { flexRender, getCoreRowModel, useReactTable, type ColumnDef } from '@tanstack/react-table';
import {
  Archive,
  Copy,
  Eye,
  MoreHorizontal,
  Pencil,
  Plus,
  RotateCcw,
  Search,
  ShieldCheck,
  UsersRound,
  X,
} from 'lucide-react';
import { usePathname, useSearchParams } from 'next/navigation';
import { replaceQueryString } from '@/lib/navigation/replace-query-string';
import { useCallback, useMemo, useState } from 'react';
import { KpiGrid } from '@/components/shared/kpi-grid';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { ErrorState } from '@/components/shared/page-states';
import { UnderlineTabs } from '@/components/shared/underline-tabs';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { RolesPermissionsSkeleton } from '@/components/skeletons';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { toast } from '@/components/ui/toast';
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
import { Textarea } from '@/components/ui/textarea';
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
  MAX_ROLE_PERMISSIONS,
  resetBuiltinRolePermissions,
  roleErrorMessage,
  saveBuiltinRolePermissions,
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
  system: 'Built-in roles',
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
    {
      label: 'All roles',
      value: kpis.total_roles.toLocaleString('en-IN'),
      icon: ShieldCheck,
      tone: 'bg-blue-50 text-blue-700',
    },
    {
      label: 'Custom roles',
      value: kpis.custom_roles.toLocaleString('en-IN'),
      helper: 'Made by your dealership',
      icon: Copy,
      tone: 'bg-violet-50 text-violet-700',
    },
    {
      label: 'MFA roles',
      value: kpis.mfa_roles.toLocaleString('en-IN'),
      helper: 'Sign in with an authenticator code',
      icon: ShieldCheck,
      tone: 'bg-emerald-50 text-emerald-700',
    },
    {
      label: 'People with a role',
      value: kpis.assigned_users.toLocaleString('en-IN'),
      helper: 'Active users',
      icon: UsersRound,
      tone: 'bg-amber-50 text-amber-700',
    },
  ];
}

function RoleRealtimeBridge({ organizationId }: { organizationId: string }) {
  useTenantRealtimeInvalidation(organizationId, [
    { resource: 'administration', queryKeys: [['role-administration']] },
  ]);
  return null;
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

/** What a role can do, by area, for a role the viewer cannot change. */
function RolePermissionsDialog({
  record,
  onClose,
}: {
  record: RoleAdministrationRecord;
  onClose: () => void;
}) {
  const modules = Map.groupBy([...record.permissions].sort(), (key) => key.split('.')[0]);
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent size="lg">
        <DialogHeader>
          <DialogTitle>{record.name}</DialogTitle>
          <DialogDescription>
            {plural(record.permissions.length, 'permission')} · held by{' '}
            {plural(record.assigned_users, 'user')}
          </DialogDescription>
        </DialogHeader>
        <dl className="max-h-[60vh] divide-y overflow-y-auto rounded-lg border">
          {[...modules].map(([module, keys]) => (
            <div key={module} className="grid gap-2 px-3 py-2.5 sm:grid-cols-[160px_1fr]">
              <dt className="text-sm font-medium capitalize">{module.replaceAll('_', ' ')}</dt>
              <dd className="flex flex-wrap gap-1">
                {keys.map((key) => (
                  <Badge key={key} variant="outline">
                    {key.slice(module.length + 1).replaceAll('_', ' ')}
                  </Badge>
                ))}
              </dd>
            </div>
          ))}
        </dl>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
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
  // A built-in role keeps its name, level and MFA rule; only its permissions change.
  const builtin = record?.system_role ? record : null;
  const [reason, setReason] = useState('');
  const selectedDelegablePermissions = selectedPermissions.filter((key) => delegableKeys.has(key));
  const added = builtin
    ? selectedDelegablePermissions.filter((key) => !builtin.permissions.includes(key))
    : [];
  const removed = builtin
    ? builtin.permissions.filter(
        (key) => delegableKeys.has(key) && !selectedPermissions.includes(key),
      )
    : [];
  const mutation = useMutation({
    mutationFn: async () => {
      if (builtin)
        await saveBuiltinRolePermissions({
          roleId: builtin.id,
          expectedUpdatedAt: builtin.updated_at,
          permissionKeys: [...selectedDelegablePermissions, ...outsideCeiling],
          reason,
        });
      else
        await saveDelegatedRole({
          roleId: record?.id,
          expectedUpdatedAt: record?.updated_at,
          name,
          roleKey,
          authorityLevel,
          requireMfa,
          permissionKeys: selectedDelegablePermissions,
        });
    },
    onSuccess: () => {
      onSaved();
      onClose();
    },
  });
  const customValid =
    name.trim().length >= 2 &&
    name.trim().length <= 100 &&
    !name.toLowerCase().includes('team leader') &&
    authorityLevel >= 1 &&
    authorityLevel < authorityCeiling &&
    selectedDelegablePermissions.length > 0 &&
    selectedDelegablePermissions.length <= MAX_ROLE_PERMISSIONS;
  const valid = builtin
    ? added.length + removed.length > 0 &&
      selectedDelegablePermissions.length + outsideCeiling.length > 0 &&
      reason.trim().length >= 5
    : customValid;

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent size="lg">
        <DialogHeader>
          <DialogTitle>
            {record
              ? `Edit ${record.name}`
              : cloneFrom
                ? `Clone ${cloneFrom.name}`
                : 'Create custom role'}
          </DialogTitle>
          <DialogDescription>
            {builtin
              ? `This changes what ${plural(builtin.assigned_users, 'user')} with this role can do, in your dealership only. You can put the default back at any time.`
              : 'You can give this role only what your own role has, at a level below yours.'}
          </DialogDescription>
        </DialogHeader>
        <form
          className="mt-4 space-y-5"
          onSubmit={(event) => {
            event.preventDefault();
            if (valid) mutation.mutate();
          }}
        >
          {!builtin && (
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
                Role key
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
                Sign-in
                <Button
                  type="button"
                  variant={requireMfa ? 'secondary' : 'outline'}
                  aria-pressed={requireMfa}
                  onClick={() => setRequireMfa((current) => !current)}
                >
                  <ShieldCheck className="size-4" />
                  {requireMfa ? 'Authenticator code required' : 'Require authenticator code'}
                </Button>
              </div>
            </div>
          )}

          {outsideCeiling.length > 0 && (
            <Alert>
              <AlertTitle>Some permissions are not yours to give</AlertTitle>
              <AlertDescription>
                {builtin ? 'These stay on the role as they are: ' : 'These are left out: '}
                {outsideCeiling.join(', ')}.
              </AlertDescription>
            </Alert>
          )}

          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="text-sm font-medium" htmlFor="role-permission-search">
                Permissions ({selectedDelegablePermissions.length} on)
              </label>
              <Input
                id="role-permission-search"
                value={permissionSearch}
                onChange={(event) => setPermissionSearch(event.target.value)}
                className="h-8 w-full sm:w-60"
                maxLength={80}
                placeholder="Search permissions"
              />
            </div>
            {permissions.data && permissions.data.length > 0 && (
              <PermissionMatrix
                permissions={permissions.data}
                selected={selectedDelegablePermissions}
                limitReached={selectedDelegablePermissions.length >= MAX_ROLE_PERMISSIONS}
                search={permissionSearch}
                onChange={setSelectedPermissions}
              />
            )}
            <div className="max-h-72 space-y-2 overflow-y-auto rounded-lg border p-3">
              {permissions.isPending && (
                <p className="text-sm text-muted-foreground">Loading permissions…</p>
              )}
              {permissions.isError && (
                <p className="text-sm text-destructive">The permission list could not be loaded.</p>
              )}
              {filteredPermissions.map((permission) => {
                const selected = selectedPermissions.includes(permission.permission_key);
                const atLimit =
                  selectedDelegablePermissions.length >= MAX_ROLE_PERMISSIONS && !selected;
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

          {builtin && added.length + removed.length > 0 && (
            <div className="space-y-3 rounded-lg border p-3">
              <p className="text-sm font-medium">
                What changes for {plural(builtin.assigned_users, 'user')}
              </p>
              {[
                { label: 'Can now', keys: added, variant: 'success' as const },
                { label: 'Can no longer', keys: removed, variant: 'destructive' as const },
              ].map((change) =>
                change.keys.length ? (
                  <div key={change.label} className="flex flex-wrap items-center gap-1">
                    <span className="mr-1 text-xs text-muted-foreground">{change.label}</span>
                    {change.keys.map((key) => (
                      <Badge key={key} variant={change.variant}>
                        {key}
                      </Badge>
                    ))}
                  </div>
                ) : null,
              )}
              <label className="grid gap-1.5 text-sm font-medium">
                Reason
                <Textarea
                  value={reason}
                  onChange={(event) => setReason(event.target.value)}
                  maxLength={500}
                  rows={2}
                  placeholder="Kept in the audit log"
                />
              </label>
            </div>
          )}

          {mutation.isError && (
            <Alert variant="destructive">
              <AlertTitle>Role not saved</AlertTitle>
              <AlertDescription>{roleErrorMessage(mutation.error)}</AlertDescription>
            </Alert>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={!valid || mutation.isPending || permissions.isError}>
              {mutation.isPending ? 'Saving…' : 'Save role'}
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
  onView,
  onClone,
  onArchive,
  onReset,
}: {
  data: RoleWorkspaceResult;
  query: RoleWorkspaceQuery;
  isFetching: boolean;
  onQueryChange: (next: Partial<RoleWorkspaceQuery>) => void;
  onEdit: (record: RoleAdministrationRecord) => void;
  onView: (record: RoleAdministrationRecord) => void;
  onReset: (record: RoleAdministrationRecord) => void;
  onClone: (record: RoleAdministrationRecord) => void;
  onArchive: (record: RoleAdministrationRecord) => void;
}) {
  const canManage = data.viewer.can_manage;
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
        header: 'Level',
        cell: ({ row }) => row.original.authority_level.toLocaleString('en-IN'),
      },
      {
        id: 'type',
        header: 'Type',
        cell: ({ row }) => (
          <div className="flex flex-wrap gap-1">
            <Badge variant={row.original.system_role ? 'secondary' : 'outline'}>
              {row.original.system_role ? 'Built-in' : 'Custom'}
            </Badge>
            {Object.keys(row.original.overrides).length ? (
              <Badge variant="warning" title="Different from the default for this role">
                Changed
              </Badge>
            ) : null}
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
            {row.original.mfa_required ? 'Required' : 'Optional'}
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
              ) : (
                <DropdownMenuItem onSelect={() => onView(row.original)}>
                  <Eye className="size-4" /> View permissions
                </DropdownMenuItem>
              )}
              {row.original.can_edit && Object.keys(row.original.overrides).length ? (
                <DropdownMenuItem onSelect={() => onReset(row.original)}>
                  <RotateCcw className="size-4" /> Reset to default
                </DropdownMenuItem>
              ) : null}
              {canManage ? (
                <DropdownMenuItem onSelect={() => onClone(row.original)}>
                  <Copy className="size-4" /> Copy as custom role
                </DropdownMenuItem>
              ) : null}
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
    [canManage, mostPermissions, onArchive, onClone, onEdit, onReset, onView],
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

  const hasFilters =
    Boolean(query.search) || query.filter !== 'all' || query.sort !== 'authority_desc';
  return (
    <Card className="sales-consultant-list-card overflow-hidden border-slate-200/90 shadow-none">
      <CardHeader className="gap-3 border-b p-4">
        <UnderlineTabs
          ariaLabel="Role filter"
          value={query.filter}
          onValueChange={(value) => onQueryChange({ filter: value as RoleFilter, page: 1 })}
          tabs={roleFilterValues.map((filter) => ({
            value: filter,
            label: filterLabels[filter],
          }))}
        />
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
          <div className="relative w-full lg:max-w-sm">
            <Search className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={query.search}
              onChange={(event) => onQueryChange({ search: event.target.value, page: 1 })}
              className="bg-white pl-9 pr-8"
              maxLength={100}
              placeholder="Search roles"
            />
            {query.search ? (
              <button
                type="button"
                aria-label="Clear search"
                onClick={() => onQueryChange({ search: '', page: 1 })}
                className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
              >
                <X className="size-3.5" />
              </button>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {hasFilters ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() =>
                  onQueryChange({ search: '', filter: 'all', sort: 'authority_desc', page: 1 })
                }
              >
                Clear filters
              </Button>
            ) : null}
            <Select
              value={query.sort}
              onValueChange={(value) =>
                onQueryChange({ sort: value as RoleWorkspaceQuery['sort'], page: 1 })
              }
            >
              <SelectTrigger className="w-[170px] bg-white [&>span]:truncate">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="authority_desc">Highest level</SelectItem>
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
                  <TableRow key={row.id} className="hover:bg-slate-50/80">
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
                      Change the search or the filter.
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
  const [viewRecord, setViewRecord] = useState<RoleAdministrationRecord | null>(null);
  const [resetRecord, setResetRecord] = useState<RoleAdministrationRecord | null>(null);
  const [resetError, setResetError] = useState<string | null>(null);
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
      const updated = { ...query, ...next };
      setQuery(updated);
      replaceQueryString(pathname, toRoleWorkspaceQueryString(updated));
    },
    [pathname, query],
  );
  const refresh = useCallback(
    (message = 'Role saved') => {
      toast.add({
        type: 'success',
        title: message,
        description: 'People with this role get the change the next time a page loads.',
      });
      void queryClient.invalidateQueries({ queryKey: ['role-administration'] });
      void queryClient.invalidateQueries({ queryKey: ['delegable-role-permissions'] });
    },
    [queryClient],
  );

  if (workspace.isPending) return <RolesPermissionsSkeleton />;
  if (workspace.isError || !workspace.data)
    return (
      <PageShell>
        <PageHeader spec={{ ...spec, primaryAction: undefined }} />
        <ErrorState
          title="Roles could not be loaded"
          description="Sign in again with your authenticator code. If it still does not open, ask your Client Admin to check your role."
          onRetry={() => void workspace.refetch()}
          retrying={workspace.isFetching}
        />
      </PageShell>
    );

  return (
    <PageShell>
      <RoleRealtimeBridge organizationId={workspace.data.viewer.organization_id} />
      <PageHeader
        spec={{ ...spec, primaryAction: undefined }}
        actions={
          workspace.data.viewer.can_manage ? (
            <Button
              className="shrink-0"
              onClick={() => {
                setEditRecord(null);
                setEditorOpen(true);
              }}
            >
              <Plus className="size-4" />
              Create custom role
            </Button>
          ) : undefined
        }
      />
      {!workspace.data.viewer.can_manage && (
        <Alert>
          <AlertTitle>You can see roles and give them to users in your branches</AlertTitle>
          <AlertDescription>
            Roles are shared by every branch, so only your Client Admin or the all-branches System
            Administrator can change them.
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
        onView={setViewRecord}
        onReset={(record) => {
          setResetError(null);
          setResetRecord(record);
        }}
      />
      {viewRecord ? (
        <RolePermissionsDialog record={viewRecord} onClose={() => setViewRecord(null)} />
      ) : null}
      {resetRecord ? (
        <ReasonDialog
          open
          onOpenChange={(open) => !open && setResetRecord(null)}
          title={`Reset ${resetRecord.name} to default`}
          description={`${plural(resetRecord.assigned_users, 'user')} with this role get the default permissions back.`}
          confirmLabel="Reset to default"
          error={resetError}
          onConfirm={async (reason) => {
            try {
              await resetBuiltinRolePermissions({
                roleId: resetRecord.id,
                expectedUpdatedAt: resetRecord.updated_at,
                reason,
              });
              setResetRecord(null);
              refresh('Role is back to its default');
            } catch (caught) {
              setResetError(roleErrorMessage(caught));
            }
          }}
        >
          <ul className="space-y-1 text-sm">
            {Object.entries(resetRecord.overrides).map(([key, change]) => (
              <li key={key} className="flex items-center gap-2">
                <Badge variant={change === 'REVOKED' ? 'success' : 'destructive'}>
                  {change === 'REVOKED' ? 'Comes back' : 'Goes away'}
                </Badge>
                {key}
              </li>
            ))}
          </ul>
        </ReasonDialog>
      ) : null}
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
              refresh(archiveRecord.archived ? 'Role restored' : 'Role archived');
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
    </PageShell>
  );
}
