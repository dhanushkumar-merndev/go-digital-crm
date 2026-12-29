'use client';

import { TablePagination } from '@/components/shared/table-pagination';
import { ErrorState } from '@/components/shared/page-states';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { flexRender, getCoreRowModel, useReactTable, type ColumnDef } from '@tanstack/react-table';
import {
  MoreHorizontal,
  Palette,
  Pencil,
  Plus,
  Search,
  ShieldCheck,
  UserRoundCog,
  X,
} from 'lucide-react';
import { usePathname, useSearchParams } from 'next/navigation';
import { replaceQueryString } from '@/lib/navigation/replace-query-string';
import { useCallback, useMemo, useState } from 'react';
import {
  hasWorkspacePermission,
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { KpiGrid } from '@/components/shared/kpi-grid';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { BranchTeamSkeleton } from '@/components/skeletons';
import { StatusBadge } from '@/components/shared/status-badge';
import { UnderlineTabs } from '@/components/shared/underline-tabs';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader } from '@/components/ui/card';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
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
import { useDebouncedValue } from '@/hooks/use-debounced-value';
import type { Metric, PageSpec } from '@/lib/domain';
import { assignmentModeLabel } from '@/features/leads/assignment-mode';
import { useTenantRealtimeInvalidation } from '@/lib/realtime/use-realtime-invalidation';
import {
  fetchBranchAdministrationWorkspace,
  fetchBranchTeamPermissions,
  fetchTeamAdministrationWorkspace,
  type BranchAdministrationRecord,
  type BranchAdministrationWorkspace,
  type BranchTeamPermissions,
  type TeamAdministrationRecord,
  type TeamAdministrationWorkspace,
} from './branch-team-api';
import {
  BranchAccessDialog,
  BranchEditorDialog,
  TeamEditorDialog,
  TeamMembersDialog,
} from './branch-team-dialogs';
import { BranchFeedbackBrandingDialog } from './branch-feedback-branding-dialog';
import { FirstCallAlertCard } from './first-call-alert-card';
import { LeadRoutingCard } from './lead-routing-card';
import { WorkingTimeCard } from './working-time-card';
import {
  administrationPageSizes,
  parseAdministrationQuery,
  toAdministrationQueryString,
  type AdministrationKind,
  type AdministrationQuery,
  type AdministrationSort,
  type AdministrationStatus,
} from './branch-team-query';

function formatDate(value: string) {
  return new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium' }).format(new Date(value));
}

function branchMetrics(result: BranchAdministrationWorkspace): Metric[] {
  return [
    { label: 'Total branches', value: result.kpis.total.toLocaleString('en-IN') },
    { label: 'Active', value: result.kpis.active.toLocaleString('en-IN') },
    { label: 'Inactive', value: result.kpis.inactive.toLocaleString('en-IN') },
    { label: 'Users assigned', value: result.kpis.users_assigned.toLocaleString('en-IN') },
  ];
}

export type TeamWorkspacePreset = 'STRUCTURE' | 'ASSIGNMENT';

function teamMetrics(result: TeamAdministrationWorkspace): Metric[] {
  return [
    { label: 'Total teams', value: result.kpis.total.toLocaleString('en-IN') },
    { label: 'Active teams', value: result.kpis.active.toLocaleString('en-IN') },
    { label: 'Telecallers / BDC', value: result.kpis.telecallers.toLocaleString('en-IN') },
    { label: 'Sales consultants', value: result.kpis.consultants.toLocaleString('en-IN') },
  ];
}

function AdministrationPagination({
  total,
  query,
  onQueryChange,
}: {
  total: number;
  query: AdministrationQuery;
  onQueryChange: (next: Partial<AdministrationQuery>) => void;
}) {
  return (
    <TablePagination
      page={query.page}
      pageSize={query.pageSize}
      total={total}
      onPageChange={(page) => onQueryChange({ page })}
    />
  );
}

function AdministrationFilters({
  kind,
  query,
  branches,
  onQueryChange,
}: {
  kind: AdministrationKind;
  query: AdministrationQuery;
  branches: Array<{ id: string; name: string }>;
  onQueryChange: (next: Partial<AdministrationQuery>) => void;
}) {
  const sorts =
    kind === 'branches'
      ? [
          ['updated:desc', 'Recently configured'],
          ['updated:asc', 'Oldest configured'],
          ['name:asc', 'Name A–Z'],
          ['name:desc', 'Name Z–A'],
          ['created:desc', 'Recently created'],
          ['teams:desc', 'Most teams'],
          ['users:desc', 'Most users'],
        ]
      : [
          ['updated:desc', 'Recently configured'],
          ['updated:asc', 'Oldest configured'],
          ['name:asc', 'Name A–Z'],
          ['name:desc', 'Name Z–A'],
          ['members:desc', 'Most members'],
          ['leads:desc', 'Most active leads'],
        ];
  const hasFilters =
    Boolean(query.search) ||
    query.status !== 'ALL' ||
    (kind === 'teams' && query.branchId !== 'all') ||
    query.sort !== 'updated:desc';
  return (
    <CardHeader className="border-b p-4">
      <div className="flex flex-col gap-3 xl:flex-row xl:items-center">
        <div className="relative min-w-0 flex-1 xl:max-w-sm">
          <Search className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={query.search}
            onChange={(event) => onQueryChange({ search: event.target.value, page: 1 })}
            className="bg-white pl-9 pr-8"
            maxLength={160}
            placeholder={
              kind === 'branches'
                ? 'Search branch, code, city, contact…'
                : 'Search team, branch, or manager…'
            }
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
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4 xl:flex xl:items-center">
          <Select
            value={query.status}
            onValueChange={(value) =>
              onQueryChange({ status: value as AdministrationStatus, page: 1 })
            }
          >
            <SelectTrigger className="w-full xl:w-[145px] [&>span]:truncate">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="ALL">All statuses</SelectItem>
              <SelectItem value="ACTIVE">Active</SelectItem>
              <SelectItem value="INACTIVE">Inactive</SelectItem>
            </SelectContent>
          </Select>
          {kind === 'teams' && (
            <Select
              value={query.branchId}
              onValueChange={(value) => onQueryChange({ branchId: value, page: 1 })}
            >
              <SelectTrigger className="w-full xl:w-[180px] [&>span]:truncate">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All branches</SelectItem>
                {branches.map((branch) => (
                  <SelectItem key={branch.id} value={branch.id}>
                    {branch.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
          <Select
            value={query.sort}
            onValueChange={(value) => onQueryChange({ sort: value as AdministrationSort, page: 1 })}
          >
            <SelectTrigger className="w-full xl:w-[185px] [&>span]:truncate">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {sorts.map(([value, label]) => (
                <SelectItem key={value} value={value}>
                  {label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select
            value={String(query.pageSize)}
            onValueChange={(value) =>
              onQueryChange({ pageSize: Number(value) as AdministrationQuery['pageSize'], page: 1 })
            }
          >
            <SelectTrigger className="w-full xl:w-[105px] [&>span]:truncate">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {administrationPageSizes.map((size) => (
                <SelectItem key={size} value={String(size)}>
                  {size} rows
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {hasFilters ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() =>
                onQueryChange({
                  search: '',
                  status: 'ALL',
                  branchId: 'all',
                  sort: 'updated:desc',
                  page: 1,
                })
              }
            >
              Clear filters
            </Button>
          ) : null}
        </div>
      </div>
    </CardHeader>
  );
}

function BranchTable({
  result,
  query,
  permissions,
  isFetching,
  onQueryChange,
  onEdit,
  onAccess,
  onBranding,
}: {
  result: BranchAdministrationWorkspace;
  query: AdministrationQuery;
  permissions: BranchTeamPermissions;
  isFetching: boolean;
  onQueryChange: (next: Partial<AdministrationQuery>) => void;
  onEdit: (record: BranchAdministrationRecord) => void;
  onAccess: (record: BranchAdministrationRecord) => void;
  onBranding: (record: BranchAdministrationRecord) => void;
}) {
  // Logo and review-page pictures need file uploads, which a support session does not have.
  const support = useWorkspaceSession()?.support ?? false;
  const columns = useMemo<ColumnDef<BranchAdministrationRecord>[]>(
    () => [
      {
        accessorKey: 'name',
        header: 'Branch',
        cell: ({ row }) => (
          <div className="min-w-44">
            <p className="font-semibold">{row.original.name}</p>
            <p className="text-xs text-muted-foreground">
              Created {formatDate(row.original.created_at)}
            </p>
          </div>
        ),
      },
      {
        accessorKey: 'code',
        header: 'Code',
        cell: ({ row }) => <Badge variant="outline">{row.original.code}</Badge>,
      },
      {
        id: 'location',
        header: 'Location',
        cell: ({ row }) => (
          <div className="min-w-40">
            <p>{row.original.city || 'City not set'}</p>
            <p className="text-xs text-muted-foreground">
              {[row.original.state, row.original.postal_code].filter(Boolean).join(' · ') ||
                'Address incomplete'}
            </p>
          </div>
        ),
      },
      {
        id: 'manager',
        header: 'Managers',
        cell: ({ row }) => (
          <span className="block max-w-52 truncate">
            {row.original.manager_names || 'Unassigned'}
          </span>
        ),
      },
      {
        id: 'structure',
        header: 'Structure',
        cell: ({ row }) => (
          <div className="min-w-28">
            <p>{row.original.active_team_count} active teams</p>
            <p className="text-xs text-muted-foreground">{row.original.user_count} users</p>
          </div>
        ),
      },
      {
        id: 'connections',
        header: 'Integrations / access',
        cell: ({ row }) => (
          <div className="min-w-28">
            <p>{row.original.integration_count} connected</p>
            <p className="text-xs text-muted-foreground">
              {row.original.explicit_access_count} given extra access
            </p>
          </div>
        ),
      },
      {
        accessorKey: 'active',
        header: 'Status',
        cell: ({ row }) => <StatusBadge value={row.original.active ? 'ACTIVE' : 'INACTIVE'} />,
      },
      {
        id: 'actions',
        header: '',
        cell: ({ row }) => (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="icon" className="size-8" aria-label="Branch actions">
                <MoreHorizontal className="size-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {permissions.canManageBranches && (
                <DropdownMenuItem onSelect={() => onEdit(row.original)}>
                  <Pencil className="size-4" />
                  Edit configuration
                </DropdownMenuItem>
              )}
              {permissions.canManageUsers && (
                <DropdownMenuItem onSelect={() => onAccess(row.original)}>
                  <ShieldCheck className="size-4" />
                  Manage branch access
                </DropdownMenuItem>
              )}
              {permissions.canManageBranches && !support && (
                <DropdownMenuItem onSelect={() => onBranding(row.original)}>
                  <Palette className="size-4" />
                  Feedback page
                </DropdownMenuItem>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        ),
      },
    ],
    [
      onAccess,
      onBranding,
      onEdit,
      permissions.canManageBranches,
      permissions.canManageUsers,
      support,
    ],
  );
  // eslint-disable-next-line react-hooks/incompatible-library
  const table = useReactTable({
    data: result.records,
    columns,
    getCoreRowModel: getCoreRowModel(),
    manualPagination: true,
    rowCount: result.total,
  });
  return (
    <Card className={`overflow-hidden shadow-none ${isFetching ? 'opacity-80' : ''}`}>
      <AdministrationFilters
        kind="branches"
        query={query}
        branches={[]}
        onQueryChange={onQueryChange}
      />
      <CardContent className="p-0">
        <div className="overflow-x-auto">
          <Table>
            <TableHeader>
              {table.getHeaderGroups().map((group) => (
                <TableRow key={group.id}>
                  {group.headers.map((header) => (
                    <TableHead key={header.id}>
                      {header.isPlaceholder
                        ? null
                        : flexRender(header.column.columnDef.header, header.getContext())}
                    </TableHead>
                  ))}
                </TableRow>
              ))}
            </TableHeader>
            <TableBody>
              {table.getRowModel().rows.map((row) => (
                <TableRow key={row.id}>
                  {row.getVisibleCells().map((cell) => (
                    <TableCell key={cell.id}>
                      {flexRender(cell.column.columnDef.cell, cell.getContext())}
                    </TableCell>
                  ))}
                </TableRow>
              ))}
              {!result.records.length && (
                <TableRow>
                  <TableCell
                    colSpan={columns.length}
                    className="h-28 text-center text-muted-foreground"
                  >
                    No branches match the current filters.
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </div>
        <AdministrationPagination
          total={result.total}
          query={query}
          onQueryChange={onQueryChange}
        />
      </CardContent>
    </Card>
  );
}

function TeamTable({
  result,
  query,
  permissions,
  isFetching,
  onQueryChange,
  onEdit,
  onMembers,
  teamPreset,
}: {
  result: TeamAdministrationWorkspace;
  query: AdministrationQuery;
  permissions: BranchTeamPermissions;
  isFetching: boolean;
  onQueryChange: (next: Partial<AdministrationQuery>) => void;
  onEdit: (record: TeamAdministrationRecord) => void;
  onMembers: (record: TeamAdministrationRecord) => void;
  teamPreset: TeamWorkspacePreset;
}) {
  const columns = useMemo<ColumnDef<TeamAdministrationRecord>[]>(() => {
    // A column tagged with a preset appears on that page only.
    const all: Array<ColumnDef<TeamAdministrationRecord> & { preset?: TeamWorkspacePreset }> = [
      {
        accessorKey: 'name',
        header: 'Team',
        cell: ({ row }) => (
          <div className="min-w-40">
            <p className="font-semibold">{row.original.name}</p>
            <p className="text-xs text-muted-foreground">
              Updated {formatDate(row.original.updated_at)}
            </p>
          </div>
        ),
      },
      {
        accessorKey: 'branch_name',
        header: 'Branch',
        cell: ({ row }) => (
          <div>
            <p>{row.original.branch_name}</p>
            {!row.original.branch_active && (
              <p className="text-xs text-amber-700">Branch inactive</p>
            )}
          </div>
        ),
      },
      {
        accessorKey: 'manager_name',
        header: 'Team manager',
        cell: ({ row }) => row.original.manager_name ?? 'Unassigned',
      },
      {
        id: 'members',
        preset: 'STRUCTURE',
        header: 'Members',
        cell: ({ row }) => (
          <div className="min-w-32">
            <p>{row.original.member_count} total</p>
            <p className="text-xs text-muted-foreground">
              {row.original.telecaller_count} BDC · {row.original.consultant_count} sales
            </p>
          </div>
        ),
      },
      {
        id: 'fresh_assignment',
        preset: 'ASSIGNMENT',
        header: 'Fresh leads',
        cell: ({ row }) => (
          <div className="min-w-36">
            <p>{assignmentModeLabel(row.original.fresh_assignment_mode)}</p>
            <p className="text-xs text-muted-foreground">
              {row.original.telecaller_count} eligible BDC
            </p>
          </div>
        ),
      },
      {
        id: 'qualified_assignment',
        preset: 'ASSIGNMENT',
        header: 'Qualified leads',
        cell: ({ row }) => (
          <div className="min-w-36">
            <p>{assignmentModeLabel(row.original.qualified_assignment_mode)}</p>
            <p className="text-xs text-muted-foreground">
              {row.original.consultant_count} eligible consultants
            </p>
          </div>
        ),
      },
      {
        id: 'workload',
        preset: 'ASSIGNMENT',
        header: 'Open workload',
        cell: ({ row }) => (
          <div>
            <p>{row.original.active_lead_count} active leads</p>
            <p className="text-xs text-muted-foreground">
              {row.original.open_followup_count} follow-ups
            </p>
          </div>
        ),
      },
      {
        accessorKey: 'active',
        preset: 'STRUCTURE',
        header: 'Status',
        cell: ({ row }) => <StatusBadge value={row.original.active ? 'ACTIVE' : 'INACTIVE'} />,
      },
      {
        id: 'actions',
        header: '',
        cell: ({ row }) =>
          permissions.canManageTeams ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="icon" className="size-8" aria-label="Team actions">
                  <MoreHorizontal className="size-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onSelect={() => onEdit(row.original)}>
                  <Pencil className="size-4" />
                  {teamPreset === 'ASSIGNMENT' ? 'Change assignment' : 'Edit team'}
                </DropdownMenuItem>
                {teamPreset === 'STRUCTURE' && permissions.canManageUsers && (
                  <DropdownMenuItem onSelect={() => onMembers(row.original)}>
                    <UserRoundCog className="size-4" />
                    Manage members
                  </DropdownMenuItem>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null,
      },
    ];
    return all
      .filter((column) => !column.preset || column.preset === teamPreset)
      .map(({ preset, ...column }) => (void preset, column));
  }, [onEdit, onMembers, permissions.canManageTeams, permissions.canManageUsers, teamPreset]);
  // eslint-disable-next-line react-hooks/incompatible-library
  const table = useReactTable({
    data: result.records,
    columns,
    getCoreRowModel: getCoreRowModel(),
    manualPagination: true,
    rowCount: result.total,
  });
  return (
    <Card className={`overflow-hidden shadow-none ${isFetching ? 'opacity-80' : ''}`}>
      <AdministrationFilters
        kind="teams"
        query={query}
        branches={result.branches}
        onQueryChange={onQueryChange}
      />
      <CardContent className="p-0">
        <div className="overflow-x-auto">
          <Table>
            <TableHeader>
              {table.getHeaderGroups().map((group) => (
                <TableRow key={group.id}>
                  {group.headers.map((header) => (
                    <TableHead key={header.id}>
                      {header.isPlaceholder
                        ? null
                        : flexRender(header.column.columnDef.header, header.getContext())}
                    </TableHead>
                  ))}
                </TableRow>
              ))}
            </TableHeader>
            <TableBody>
              {table.getRowModel().rows.map((row) => (
                <TableRow key={row.id}>
                  {row.getVisibleCells().map((cell) => (
                    <TableCell key={cell.id}>
                      {flexRender(cell.column.columnDef.cell, cell.getContext())}
                    </TableCell>
                  ))}
                </TableRow>
              ))}
              {!result.records.length && (
                <TableRow>
                  <TableCell
                    colSpan={columns.length}
                    className="h-28 text-center text-muted-foreground"
                  >
                    No teams match the current filters.
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </div>
        <AdministrationPagination
          total={result.total}
          query={query}
          onQueryChange={onQueryChange}
        />
      </CardContent>
    </Card>
  );
}

export function BranchTeamWorkspace({
  kind,
  teamPreset = 'STRUCTURE',
  role,
  spec,
}: {
  kind: AdministrationKind;
  /** Teams lists who is in a team; Lead & Assignment Settings lists how it routes leads. */
  teamPreset?: TeamWorkspacePreset;
  role: string;
  spec: PageSpec;
}) {
  const session = useWorkspaceSession();
  const useWorkspaceBootstrap = Boolean(session?.organizationId);
  const queryScope = useMemo(
    () => (useWorkspaceBootstrap ? workspaceQueryScope(session) : (['legacy', role] as const)),
    [role, session, useWorkspaceBootstrap],
  );
  const bootstrapPermissions: BranchTeamPermissions | undefined = useWorkspaceBootstrap
    ? {
        organizationId: session!.organizationId as string,
        userId: session!.userId,
        roleKey: session!.roleKey,
        dataScope: session!.dataScope ?? 'unknown',
        scopeKey: session!.scopeKey,
        canManageBranches: hasWorkspacePermission(session, 'branch.manage'),
        canManageTeams: hasWorkspacePermission(session, 'team.manage'),
        canManageUsers: hasWorkspacePermission(session, 'user.manage'),
      }
    : undefined;
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const [query, setQuery] = useState(() => parseAdministrationQuery(searchParams, kind));
  const debouncedSearch = useDebouncedValue(query.search, 300);
  const requestQuery = useMemo(
    () => ({ ...query, search: debouncedSearch }),
    [debouncedSearch, query],
  );
  const [assignmentTab, setAssignmentTab] = useState<'routing' | 'hours' | 'teams'>('routing');
  const [branchEditor, setBranchEditor] = useState<BranchAdministrationRecord | null | 'create'>(
    null,
  );
  const [branchAccess, setBranchAccess] = useState<BranchAdministrationRecord | null>(null);
  const [branchBranding, setBranchBranding] = useState<BranchAdministrationRecord | null>(null);
  const [teamEditor, setTeamEditor] = useState<TeamAdministrationRecord | null | 'create'>(null);
  const [teamMembers, setTeamMembers] = useState<TeamAdministrationRecord | null>(null);
  const queryClient = useQueryClient();
  const legacyPermissions = useQuery({
    queryKey: ['branch-team-permissions', ...queryScope],
    queryFn: fetchBranchTeamPermissions,
    enabled: !useWorkspaceBootstrap,
    staleTime: 60_000,
  });
  const permissions = bootstrapPermissions ?? legacyPermissions.data;
  useTenantRealtimeInvalidation(permissions?.organizationId, [
    {
      resource: 'administration',
      queryKeys: [
        ['branch-team-workspace', permissions?.organizationId],
        ['team-administration-options'],
        ['branch-access-options'],
      ],
    },
  ]);
  const workspace = useQuery<BranchAdministrationWorkspace | TeamAdministrationWorkspace>({
    queryKey: ['branch-team-workspace', ...queryScope, kind, requestQuery],
    queryFn: () =>
      kind === 'branches'
        ? fetchBranchAdministrationWorkspace(requestQuery)
        : fetchTeamAdministrationWorkspace(requestQuery),
    enabled: Boolean(
      permissions &&
      (kind === 'branches' ? permissions.canManageBranches : permissions.canManageTeams),
    ),
    placeholderData: keepPreviousData,
  });
  const onQueryChange = useCallback(
    (next: Partial<AdministrationQuery>) => {
      const updated = { ...query, ...next };
      setQuery(updated);
      replaceQueryString(pathname, toAdministrationQueryString(updated));
    },
    [pathname, query],
  );
  const invalidate = useCallback(() => {
    void queryClient.invalidateQueries({
      queryKey: ['branch-team-workspace', permissions?.organizationId],
    });
    void queryClient.invalidateQueries({ queryKey: ['team-administration-options'] });
    void queryClient.invalidateQueries({ queryKey: ['branch-access-options'] });
    void queryClient.invalidateQueries({ queryKey: ['tenant-user-administration'] });
  }, [permissions?.organizationId, queryClient]);

  if (
    (!useWorkspaceBootstrap && legacyPermissions.isPending) ||
    (workspace.isPending && permissions)
  )
    return <BranchTeamSkeleton />;
  if (
    (!useWorkspaceBootstrap && legacyPermissions.isError) ||
    workspace.isError ||
    !permissions ||
    !workspace.data
  )
    return (
      <PageShell>
        <PageHeader spec={{ ...spec, primaryAction: undefined }} />
        <ErrorState
          title="Administration workspace is unavailable"
          description="Your permission/scope or migration state needs attention."
          reference="GDM-BRANCH-TEAM-QUERY"
          onRetry={() => {
            if (!useWorkspaceBootstrap) void legacyPermissions.refetch();
            void workspace.refetch();
          }}
          retrying={workspace.isFetching}
        />
      </PageShell>
    );
  const isBranchResult = kind === 'branches';
  const branchResult = isBranchResult ? (workspace.data as BranchAdministrationWorkspace) : null;
  const teamResult = !isBranchResult ? (workspace.data as TeamAdministrationWorkspace) : null;
  const canCreate =
    kind === 'branches'
      ? ['ALL_BRANCHES', 'ORGANIZATION'].includes(permissions.dataScope) &&
        permissions.canManageBranches
      : teamPreset === 'STRUCTURE' && permissions.canManageTeams;
  return (
    <PageShell>
      <PageHeader
        spec={{ ...spec, primaryAction: undefined }}
        actions={
          <>
            {canCreate && (
              <Button
                className="shrink-0"
                onClick={() =>
                  kind === 'branches' ? setBranchEditor('create') : setTeamEditor('create')
                }
              >
                <Plus className="size-4" />
                {kind === 'branches' ? 'Create branch' : 'Create team'}
              </Button>
            )}
          </>
        }
      />
      <div className="space-y-5">
        {/* The team counts belong to Teams; the assignment page does not repeat them. */}
        {branchResult ? (
          <KpiGrid metrics={branchMetrics(branchResult)} />
        ) : teamPreset === 'STRUCTURE' ? (
          <KpiGrid metrics={teamMetrics(teamResult!)} />
        ) : teamPreset === 'ASSIGNMENT' && permissions.canManageTeams ? (
          <UnderlineTabs
            ariaLabel="Lead & assignment sections"
            value={assignmentTab}
            onValueChange={(value) => setAssignmentTab(value as typeof assignmentTab)}
            tabs={[
              { value: 'routing', label: 'Routing & alerts' },
              { value: 'hours', label: 'Working hours' },
              { value: 'teams', label: 'Teams' },
            ]}
          />
        ) : null}
        {branchResult ? (
          <BranchTable
            result={branchResult}
            query={query}
            permissions={permissions}
            isFetching={workspace.isFetching}
            onQueryChange={onQueryChange}
            onEdit={setBranchEditor}
            onAccess={setBranchAccess}
            onBranding={setBranchBranding}
          />
        ) : teamPreset === 'ASSIGNMENT' && permissions.canManageTeams ? (
          assignmentTab === 'routing' ? (
            <div className="space-y-5">
              <LeadRoutingCard />
              <FirstCallAlertCard />
            </div>
          ) : assignmentTab === 'hours' ? (
            <WorkingTimeCard />
          ) : (
            <TeamTable
              result={teamResult!}
              query={query}
              permissions={permissions}
              isFetching={workspace.isFetching}
              onQueryChange={onQueryChange}
              onEdit={setTeamEditor}
              onMembers={setTeamMembers}
              teamPreset={teamPreset}
            />
          )
        ) : (
          <TeamTable
            result={teamResult!}
            query={query}
            permissions={permissions}
            isFetching={workspace.isFetching}
            onQueryChange={onQueryChange}
            onEdit={setTeamEditor}
            onMembers={setTeamMembers}
            teamPreset={teamPreset}
          />
        )}
      </div>
      {branchEditor && (
        <BranchEditorDialog
          key={
            branchEditor === 'create' ? 'new-branch' : `${branchEditor.id}:${branchEditor.version}`
          }
          record={branchEditor === 'create' ? null : branchEditor}
          open
          onOpenChange={(open) => !open && setBranchEditor(null)}
          onSaved={invalidate}
        />
      )}
      {branchAccess && (
        <BranchAccessDialog
          key={`${branchAccess.id}:${branchAccess.version}`}
          branch={branchAccess}
          open
          onOpenChange={(open) => !open && setBranchAccess(null)}
          onSaved={invalidate}
        />
      )}
      {branchBranding && permissions && (
        <BranchFeedbackBrandingDialog
          key={`${branchBranding.id}:${branchBranding.version}`}
          branch={branchBranding}
          organizationId={permissions.organizationId}
          open
          onOpenChange={(open) => !open && setBranchBranding(null)}
          onSaved={invalidate}
        />
      )}
      {teamEditor && (
        <TeamEditorDialog
          key={teamEditor === 'create' ? 'new-team' : `${teamEditor.id}:${teamEditor.version}`}
          record={teamEditor === 'create' ? null : teamEditor}
          open
          onOpenChange={(open) => !open && setTeamEditor(null)}
          onSaved={invalidate}
        />
      )}
      {teamMembers && (
        <TeamMembersDialog
          key={`${teamMembers.id}:${teamMembers.version}`}
          team={teamMembers}
          open
          onOpenChange={(open) => !open && setTeamMembers(null)}
          onSaved={invalidate}
        />
      )}
    </PageShell>
  );
}
