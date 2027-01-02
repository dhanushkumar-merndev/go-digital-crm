'use client';

import { UserSessionsCard } from '../user-sessions-card';
import { TablePagination } from '@/components/shared/table-pagination';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { flexRender, getCoreRowModel, useReactTable, type ColumnDef } from '@tanstack/react-table';
import {
  LockOpen,
  LogIn,
  Plus,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Upload,
  X,
} from 'lucide-react';
import { usePathname, useSearchParams } from 'next/navigation';
import { replaceQueryString } from '@/lib/navigation/replace-query-string';
import { useCallback, useMemo, useState } from 'react';
import { Meter, SegmentBar } from '@/components/shared/meter';
import { SectionCard } from '@/components/shared/section-card';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { ErrorState } from '@/components/shared/page-states';
import { UnderlineTabs } from '@/components/shared/underline-tabs';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { AdminUsersSkeleton } from '@/components/skeletons';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Avatar, AvatarFallback } from '@/components/ui/avatar';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader } from '@/components/ui/card';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { toast } from '@/components/ui/toast';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { useDebouncedValue } from '@/hooks/use-debounced-value';
import type { PageSpec } from '@/lib/domain';
import { useTenantRealtimeInvalidation } from '@/lib/realtime/use-realtime-invalidation';
import {
  fetchUserAdministrationOptions,
  fetchUserWorkspace,
  describeInviteTelecmiOutcome,
  inviteTenantUser,
  unlockUserLogin,
  type InviteTelecmiOutcome,
  updateTenantUser,
  UserAdministrationError,
  type UserAdministrationMode,
  type UserAdministrationOptions,
  type UserAdministrationRecord,
  type UserDataScope,
  type UserWorkspaceResult,
} from './user-workspace-api';
import {
  parseUserWorkspaceQuery,
  toUserWorkspaceQueryString,
  type UserStatusFilter,
  type UserWorkspaceQuery,
  userScopes,
} from './user-workspace-query';
import { fetchOpenWork } from './handover-api';
import { HandoverDialog } from './handover-dialog';
import { WorkWithoutOwnerCard } from './work-without-owner-card';
import {
  UserAccessActionDialog,
  UserRowActions,
  type UserAccessAction,
} from './user-access-actions';
import { UserImportDialog } from './user-import-dialog';

const statusLabels: Record<UserStatusFilter, string> = {
  all: 'All users',
  active: 'Active',
  inactive: 'Inactive',
  locked: 'Locked',
  invited: 'Invited, not signed in',
  'mfa-required': 'MFA required',
  'mfa-enrolled': 'MFA enabled',
  'mfa-not-enrolled': 'MFA not enabled',
};

const scopeLabels: Record<UserDataScope, string> = {
  OWN_RECORDS: 'Own records',
  OWN_TEAM: 'Own team',
  ONE_BRANCH: 'One branch',
  SELECTED_BRANCHES: 'Selected branches',
  ALL_BRANCHES: 'All branches',
  ORGANIZATION: 'Organization',
};

function initials(value: string) {
  return value
    .split(/\s+/)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase())
    .join('');
}

function formatDate(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? '—'
    : new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeStyle: 'short' }).format(date);
}

/**
 * Who can work right now, at a glance: one bar split into account states, and two meters for
 * MFA and recent sign-ins. Every coloured part sets the matching filter on the table below.
 */
function UserSummary({
  kpis,
  mode,
  status,
  onStatus,
}: {
  kpis: UserWorkspaceResult['kpis'];
  mode: UserAdministrationMode;
  status: UserStatusFilter;
  onStatus: (status: UserStatusFilter) => void;
}) {
  const invited = kpis.invited_users ?? 0;
  const locked = kpis.locked_users ?? 0;
  const working = Math.max(0, kpis.active_users - invited - locked);
  const toggle = (next: UserStatusFilter) => () => onStatus(status === next ? 'all' : next);
  return (
    <SectionCard
      title={
        mode === 'CLIENT_ADMIN_BOOTSTRAP' ? 'Client Admins at a glance' : 'Your team at a glance'
      }
      description="Click a colour or a bar to show only those users."
    >
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)]">
        <div className="space-y-3">
          <div className="flex items-baseline gap-2">
            <p className="text-3xl font-semibold tabular-nums">
              {kpis.total_users.toLocaleString('en-IN')}
            </p>
            <p className="text-sm text-muted-foreground">users within your scope</p>
          </div>
          <SegmentBar
            segments={[
              {
                label: 'Active',
                value: working,
                tone: 'good',
                onSelect: toggle('active'),
                active: status === 'active',
              },
              {
                label: 'Invited, not signed in',
                value: invited,
                tone: 'info',
                onSelect: toggle('invited'),
                active: status === 'invited',
              },
              {
                label: 'Locked',
                value: locked,
                tone: 'bad',
                onSelect: toggle('locked'),
                active: status === 'locked',
              },
              {
                label: 'Disabled',
                value: kpis.inactive_users,
                tone: 'muted',
                onSelect: toggle('inactive'),
                active: status === 'inactive',
              },
            ]}
          />
        </div>
        <div className="space-y-1">
          <Meter
            label="MFA set up"
            part={kpis.mfa_enabled ?? 0}
            whole={kpis.mfa_required}
            icon={ShieldCheck}
            detail={
              !kpis.mfa_required
                ? 'No role here requires an authenticator'
                : kpis.mfa_required > (kpis.mfa_enabled ?? 0)
                  ? `${kpis.mfa_required - (kpis.mfa_enabled ?? 0)} still to scan the QR code. Click to see who.`
                  : 'Everyone who needs an authenticator has one'
            }
            onSelect={toggle('mfa-not-enrolled')}
          />
          <Meter
            label="Signed in this week"
            part={kpis.signed_in_7d ?? 0}
            whole={kpis.active_users}
            tone="info"
            icon={LogIn}
            detail="Active users who opened the CRM in the last 7 days"
          />
        </div>
      </div>
    </SectionCard>
  );
}

function UserRealtimeBridge({ organizationId }: { organizationId: string }) {
  useTenantRealtimeInvalidation(organizationId, [
    { resource: 'administration', queryKeys: [['tenant-user-administration']] },
  ]);
  return null;
}

type EditorState = {
  email: string;
  fullName: string;
  phone: string;
  employeeId: string;
  roleId: string;
  dataScope: UserDataScope;
  scopeBranchId: string;
  selectedBranchIds: string[];
  teamIds: string[];
  active: boolean;
  mfaRequired: boolean;
};

function initialEditorState(
  record: UserAdministrationRecord | null,
  options: UserAdministrationOptions | undefined,
  mode: UserAdministrationMode,
): EditorState {
  if (record)
    return {
      email: record.email,
      fullName: record.full_name,
      phone: record.phone ?? '',
      employeeId: record.employee_id ?? '',
      roleId: record.role_id,
      dataScope: record.data_scope,
      scopeBranchId: record.scope_branch_id ?? '',
      selectedBranchIds: record.selected_branch_ids,
      teamIds: record.teams.map((team) => team.id),
      active: record.active,
      mfaRequired: record.mfa_required,
    };
  const defaultScope: UserDataScope =
    mode === 'CLIENT_ADMIN_BOOTSTRAP'
      ? 'ORGANIZATION'
      : options?.branches.length
        ? 'ONE_BRANCH'
        : 'ORGANIZATION';
  // The highest role is first in the list, so an admin picks a role instead of starting on it.
  const firstRole = mode === 'CLIENT_ADMIN_BOOTSTRAP' ? options?.roles[0] : undefined;
  return {
    email: '',
    fullName: '',
    phone: '',
    employeeId: '',
    roleId: firstRole?.id ?? '',
    dataScope: defaultScope,
    scopeBranchId: defaultScope === 'ONE_BRANCH' ? (options?.branches[0]?.id ?? '') : '',
    selectedBranchIds: [],
    teamIds: [],
    active: true,
    mfaRequired: firstRole?.mfa_required ?? false,
  };
}

/** The scopes the form offers for a role; the server checks the same rules again. */
function scopesForRole(
  roleKey: string | undefined,
  options: UserAdministrationOptions,
  mode: UserAdministrationMode,
  record: UserAdministrationRecord | null,
) {
  // A user keeps the scope they already have, even one this admin could not hand out.
  const current = record && record.role_key === roleKey ? record.data_scope : null;
  if (mode === 'USER_ADMIN' && (roleKey === 'system_administrator' || roleKey === 'client_admin')) {
    // "Organization" and "All branches" reach the same branches: show one of them.
    const all: UserDataScope = current === 'ORGANIZATION' ? 'ORGANIZATION' : 'ALL_BRANCHES';
    const values: UserDataScope[] =
      roleKey === 'client_admin' ? [all] : ['ONE_BRANCH', 'SELECTED_BRANCHES', all];
    return values.map((value) => ({
      value,
      label: value === all ? scopeLabels.ALL_BRANCHES : scopeLabels[value],
    }));
  }
  const allowed = options.data_scopes.filter(({ value }) => {
    if (mode === 'CLIENT_ADMIN_BOOTSTRAP') return !['OWN_RECORDS', 'OWN_TEAM'].includes(value);
    if (roleKey === 'team_manager') return value !== 'OWN_RECORDS';
    if (['sales_consultant', 'telecaller_bdc'].includes(roleKey ?? '')) return value !== 'OWN_TEAM';
    return !['OWN_RECORDS', 'OWN_TEAM'].includes(value);
  });
  return current && !allowed.some(({ value }) => value === current)
    ? [...allowed, { value: current, label: scopeLabels[current] }]
    : allowed;
}

function UserEditorDialog({
  record,
  mode,
  options,
  onClose,
  onSaved,
  onAccessChanged,
}: {
  record: UserAdministrationRecord | null;
  mode: UserAdministrationMode;
  options: UserAdministrationOptions;
  onClose: () => void;
  onSaved: (message: string) => void;
  onAccessChanged: (record: UserAdministrationRecord) => void;
}) {
  const [form, setForm] = useState(() => initialEditorState(record, options, mode));
  const [requestId, setRequestId] = useState('');
  const selectedRole = options.roles.find((role) => role.id === form.roleId) ?? null;
  const supportsTeams = ['team_manager', 'sales_consultant', 'telecaller_bdc'].includes(
    selectedRole?.role_key ?? '',
  );
  const requiresSingleTeam = selectedRole?.role_key === 'sales_consultant';
  const isSystemAdmin = selectedRole?.role_key === 'system_administrator';
  const availableScopes = scopesForRole(selectedRole?.role_key, options, mode, record);
  // One System Administrator per branch, plus one for all branches. Their own places stay free.
  const coverage = options.system_admin_coverage.filter((entry) => entry.user_id !== record?.id);
  const allBranchesHolder = coverage.find((entry) => entry.all_branches)?.full_name;
  const takenBranches = coverage.filter((entry) => !entry.all_branches && entry.branch_id);
  const freeBranches = options.branches.filter(
    (branch) => !takenBranches.some((entry) => entry.branch_id === branch.id),
  );
  const offeredBranches = isSystemAdmin ? freeBranches : options.branches;
  const allBranchesTaken =
    isSystemAdmin &&
    Boolean(allBranchesHolder) &&
    ['ALL_BRANCHES', 'ORGANIZATION'].includes(form.dataScope);
  const targetBranchIds =
    form.dataScope === 'ONE_BRANCH'
      ? [form.scopeBranchId]
      : form.dataScope === 'SELECTED_BRANCHES'
        ? form.selectedBranchIds
        : [];
  const visibleTeams = options.teams.filter(
    (team) => targetBranchIds.length === 0 || targetBranchIds.includes(team.branch_id),
  );
  const effectiveMfa = form.mfaRequired || Boolean(selectedRole?.mfa_required);
  const scopeShapeValid =
    (form.dataScope === 'ONE_BRANCH' && Boolean(form.scopeBranchId)) ||
    (form.dataScope === 'SELECTED_BRANCHES' && form.selectedBranchIds.length > 0) ||
    (!['ONE_BRANCH', 'SELECTED_BRANCHES'].includes(form.dataScope) && !allBranchesTaken);
  const teamShapeValid =
    (!['OWN_RECORDS', 'OWN_TEAM'].includes(form.dataScope) || form.teamIds.length > 0) &&
    (!requiresSingleTeam || form.teamIds.length <= 1);
  const valid =
    form.fullName.trim().length >= 2 &&
    form.fullName.trim().length <= 160 &&
    Boolean(form.roleId) &&
    scopeShapeValid &&
    teamShapeValid &&
    (record !== null || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(form.email.trim()));
  const mutation = useMutation({
    mutationFn: async () => {
      const stableRequestId = requestId || crypto.randomUUID();
      setRequestId(stableRequestId);
      const common = {
        mode,
        fullName: form.fullName,
        phone: form.phone,
        employeeId: form.employeeId,
        roleId: form.roleId,
        dataScope: form.dataScope,
        scopeBranchId: form.dataScope === 'ONE_BRANCH' ? form.scopeBranchId : null,
        selectedBranchIds: form.dataScope === 'SELECTED_BRANCHES' ? form.selectedBranchIds : [],
        teamIds: supportsTeams ? form.teamIds : [],
        active: form.active,
        mfaRequired: effectiveMfa,
        requestId: stableRequestId,
      };
      return record
        ? updateTenantUser({
            ...common,
            userId: record.id,
            expectedVersion: record.version,
          })
        : inviteTenantUser({ ...common, email: form.email });
    },
    onSuccess: (result) => {
      const telecmi = !record
        ? describeInviteTelecmiOutcome((result as { telecmi?: InviteTelecmiOutcome }).telecmi)
        : null;
      // A new role, branch or team can leave open work behind that they may no longer touch.
      if (
        record &&
        mode === 'USER_ADMIN' &&
        ((record.active && !form.active) ||
          form.roleId !== record.role_id ||
          form.dataScope !== record.data_scope ||
          (form.dataScope === 'ONE_BRANCH' && form.scopeBranchId !== record.scope_branch_id) ||
          record.selected_branch_ids.some((id) => !form.selectedBranchIds.includes(id)) ||
          record.teams.some((team) => !supportsTeams || !form.teamIds.includes(team.id)))
      )
        onAccessChanged(record);
      onSaved(
        record
          ? 'User access updated'
          : telecmi
            ? `Secure invitation sent. ${telecmi}`
            : 'Secure invitation sent',
      );
      onClose();
    },
  });

  const setScope = (value: UserDataScope) => {
    setRequestId('');
    setForm((current) => ({
      ...current,
      dataScope: value,
      scopeBranchId:
        value === 'ONE_BRANCH' ? current.scopeBranchId || offeredBranches[0]?.id || '' : '',
      selectedBranchIds: value === 'SELECTED_BRANCHES' ? current.selectedBranchIds : [],
      teamIds: ['OWN_RECORDS', 'OWN_TEAM'].includes(value) ? current.teamIds : [],
    }));
  };

  const setRole = (roleId: string) => {
    const role = options.roles.find((option) => option.id === roleId);
    const scopes = scopesForRole(role?.role_key, options, mode, record);
    const branches = role?.role_key === 'system_administrator' ? freeBranches : options.branches;
    const offered = (id: string) => branches.some((branch) => branch.id === id);
    setRequestId('');
    setForm((current) => {
      const dataScope = scopes.some(({ value }) => value === current.dataScope)
        ? current.dataScope
        : (scopes[0]?.value ?? current.dataScope);
      return {
        ...current,
        roleId,
        dataScope,
        scopeBranchId:
          dataScope !== 'ONE_BRANCH'
            ? ''
            : offered(current.scopeBranchId)
              ? current.scopeBranchId
              : (branches[0]?.id ?? ''),
        selectedBranchIds:
          dataScope === 'SELECTED_BRANCHES' ? current.selectedBranchIds.filter(offered) : [],
        teamIds: [],
        mfaRequired: current.mfaRequired || Boolean(role?.mfa_required),
      };
    });
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent size="lg">
        <DialogHeader>
          <DialogTitle>
            {record
              ? mode === 'CLIENT_ADMIN_BOOTSTRAP'
                ? 'Manage Client Admin'
                : 'Edit user'
              : mode === 'CLIENT_ADMIN_BOOTSTRAP'
                ? 'Invite Client Admin'
                : 'Invite user'}
          </DialogTitle>
          <DialogDescription>
            You can give roles below your own, in the branches you work in. Disabling an account
            keeps its history.
          </DialogDescription>
        </DialogHeader>
        <form
          className="mt-4 space-y-5"
          onSubmit={(event) => {
            event.preventDefault();
            if (valid) mutation.mutate();
          }}
        >
          <div className="grid gap-4 sm:grid-cols-2">
            <label className="grid gap-1.5 text-sm font-medium">
              Full name
              <Input
                value={form.fullName}
                onChange={(event) => {
                  setRequestId('');
                  setForm((current) => ({ ...current, fullName: event.target.value }));
                }}
                minLength={2}
                maxLength={160}
                required
              />
            </label>
            <label className="grid gap-1.5 text-sm font-medium">
              Email
              <Input
                type="email"
                value={form.email}
                onChange={(event) => {
                  setRequestId('');
                  setForm((current) => ({ ...current, email: event.target.value }));
                }}
                disabled={Boolean(record)}
                maxLength={254}
                required={!record}
              />
              {record && (
                <span className="text-xs font-normal text-muted-foreground">
                  The sign-in email cannot be changed here.
                </span>
              )}
            </label>
            <label className="grid gap-1.5 text-sm font-medium">
              Phone
              <Input
                value={form.phone}
                onChange={(event) => {
                  setRequestId('');
                  setForm((current) => ({ ...current, phone: event.target.value }));
                }}
                maxLength={32}
                placeholder="+91 98765 43210"
              />
            </label>
            <label className="grid gap-1.5 text-sm font-medium">
              Employee ID
              <Input
                value={form.employeeId}
                onChange={(event) => {
                  setRequestId('');
                  setForm((current) => ({ ...current, employeeId: event.target.value }));
                }}
                maxLength={64}
              />
            </label>
            <label className="grid gap-1.5 text-sm font-medium">
              Role
              <Select value={form.roleId} onValueChange={setRole}>
                <SelectTrigger className="[&>span]:truncate">
                  <SelectValue placeholder="Select role" />
                </SelectTrigger>
                <SelectContent>
                  {options.roles.map((role) => (
                    <SelectItem key={role.id} value={role.id}>
                      {role.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
            <label className="grid gap-1.5 text-sm font-medium">
              Branches they work in
              <Select
                value={form.dataScope}
                onValueChange={(value) => setScope(value as UserDataScope)}
              >
                <SelectTrigger className="[&>span]:truncate">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {availableScopes.map((scope) => (
                    <SelectItem
                      key={scope.value}
                      value={scope.value}
                      disabled={
                        isSystemAdmin &&
                        Boolean(allBranchesHolder) &&
                        ['ALL_BRANCHES', 'ORGANIZATION'].includes(scope.value)
                      }
                    >
                      {scope.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
          </div>

          {isSystemAdmin && (allBranchesHolder || takenBranches.length > 0) && (
            <Alert>
              <AlertTitle>Each branch has one System Administrator</AlertTitle>
              <AlertDescription>
                <ul className="space-y-0.5">
                  {allBranchesHolder && <li>All branches: {allBranchesHolder}</li>}
                  {takenBranches.map((entry) => (
                    <li key={entry.branch_id}>
                      {options.branches.find((branch) => branch.id === entry.branch_id)?.name ??
                        'Another branch'}
                      : {entry.full_name}
                    </li>
                  ))}
                </ul>
                {freeBranches.length === 0
                  ? 'Every branch is taken. Disable or move one of them first.'
                  : 'These are not offered below.'}
              </AlertDescription>
            </Alert>
          )}

          {form.dataScope === 'ONE_BRANCH' && (
            <label className="grid gap-1.5 text-sm font-medium">
              Assigned branch
              <Select
                value={form.scopeBranchId}
                onValueChange={(value) => {
                  setRequestId('');
                  setForm((current) => ({ ...current, scopeBranchId: value, teamIds: [] }));
                }}
              >
                <SelectTrigger className="[&>span]:truncate">
                  <SelectValue placeholder="Select branch" />
                </SelectTrigger>
                <SelectContent>
                  {offeredBranches.map((branch) => (
                    <SelectItem key={branch.id} value={branch.id}>
                      {branch.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
          )}

          {form.dataScope === 'SELECTED_BRANCHES' && (
            <div className="space-y-2">
              <p className="text-sm font-medium">Selected branches</p>
              <div className="grid max-h-48 gap-2 overflow-y-auto rounded-lg border p-3 sm:grid-cols-2">
                {offeredBranches.map((branch) => {
                  const selected = form.selectedBranchIds.includes(branch.id);
                  return (
                    <Button
                      key={branch.id}
                      type="button"
                      variant={selected ? 'secondary' : 'outline'}
                      aria-pressed={selected}
                      className="justify-start"
                      onClick={() => {
                        setRequestId('');
                        setForm((current) => ({
                          ...current,
                          selectedBranchIds: selected
                            ? current.selectedBranchIds.filter((id) => id !== branch.id)
                            : [...current.selectedBranchIds, branch.id],
                          teamIds: current.teamIds.filter(
                            (id) =>
                              options.teams.find((team) => team.id === id)?.branch_id !== branch.id,
                          ),
                        }));
                      }}
                    >
                      {branch.name}
                    </Button>
                  );
                })}
              </div>
            </div>
          )}

          {supportsTeams && (
            <div className="space-y-2">
              <p className="text-sm font-medium">
                {requiresSingleTeam ? 'Team membership (choose one)' : 'Team membership'}
                {['OWN_RECORDS', 'OWN_TEAM'].includes(form.dataScope)
                  ? ' (required)'
                  : ' (optional)'}
              </p>
              <div className="grid max-h-48 gap-2 overflow-y-auto rounded-lg border p-3 sm:grid-cols-2">
                {visibleTeams.length === 0 && (
                  <p className="text-sm text-muted-foreground sm:col-span-2">
                    No active team is available in the selected branch scope.
                  </p>
                )}
                {visibleTeams.map((team) => {
                  const selected = form.teamIds.includes(team.id);
                  return (
                    <Button
                      key={team.id}
                      type="button"
                      variant={selected ? 'secondary' : 'outline'}
                      aria-pressed={selected}
                      className="justify-start"
                      onClick={() => {
                        setRequestId('');
                        setForm((current) => ({
                          ...current,
                          teamIds: selected
                            ? current.teamIds.filter((id) => id !== team.id)
                            : requiresSingleTeam
                              ? [team.id]
                              : [...current.teamIds, team.id],
                        }));
                      }}
                    >
                      {team.name}
                    </Button>
                  );
                })}
              </div>
            </div>
          )}

          <div className="grid gap-3 sm:grid-cols-2">
            <label className="flex items-center justify-between gap-3 rounded-lg border bg-white px-3 py-2.5 text-sm">
              <span>
                <span className="block font-medium">Account active</span>
                <span className="block text-xs text-muted-foreground">
                  {form.active ? 'This person can sign in.' : 'This person cannot sign in.'}
                </span>
              </span>
              <Switch
                checked={form.active}
                onCheckedChange={(active) => {
                  setRequestId('');
                  setForm((current) => ({ ...current, active }));
                }}
              />
            </label>
            <label className="flex items-center justify-between gap-3 rounded-lg border bg-white px-3 py-2.5 text-sm">
              <span>
                <span className="block font-medium">Authenticator code</span>
                <span className="block text-xs text-muted-foreground">
                  {selectedRole?.mfa_required
                    ? 'Always asked for this role.'
                    : 'Asked at sign-in, from their phone app.'}
                </span>
              </span>
              <Switch
                checked={effectiveMfa}
                disabled={Boolean(selectedRole?.mfa_required)}
                onCheckedChange={(mfaRequired) => {
                  setRequestId('');
                  setForm((current) => ({ ...current, mfaRequired }));
                }}
              />
            </label>
          </div>
          {!form.active && (
            <Alert variant="destructive">
              <AlertTitle>CRM access will be blocked</AlertTitle>
              <AlertDescription>
                Their history is kept, and you can switch the account on again here.
              </AlertDescription>
            </Alert>
          )}
          {mutation.isError && (
            <Alert variant="destructive">
              <AlertTitle>
                {mutation.error instanceof UserAdministrationError &&
                mutation.error.code === 'STALE_USER_VERSION'
                  ? 'This user changed in another session'
                  : 'User change not saved'}
              </AlertTitle>
              <AlertDescription>
                {mutation.error instanceof Error
                  ? mutation.error.message
                  : 'Review the role and scope values, then try again.'}
              </AlertDescription>
            </Alert>
          )}
          {record && mode === 'USER_ADMIN' && (
            <SignInLockControl userId={record.id} onCleared={onSaved} />
          )}
          {record && mode === 'USER_ADMIN' && (
            <UserSessionsCard
              userId={record.id}
              scopeKey={['user-admin']}
              title="This user's signed-in devices"
            />
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={!valid || mutation.isPending}>
              {mutation.isPending ? 'Saving…' : record ? 'Save user' : 'Send secure invite'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Five wrong passwords lock an account for 15 minutes or more (ten wrong MFA codes lock MFA
 * for 30). An administrator can clear the lock early once the user is verified.
 */
function SignInLockControl({
  userId,
  onCleared,
}: {
  userId: string;
  onCleared: (message: string) => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const unlock = useMutation({
    mutationFn: () => unlockUserLogin(userId),
    onSuccess: (result) => {
      setConfirming(false);
      onCleared(
        result.unlocked ? 'Sign-in lock cleared' : 'This user had no sign-in lock to clear',
      );
    },
  });
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border p-3">
      <div className="min-w-0 text-sm">
        <p className="font-medium">Sign-in lock</p>
        <p className="text-muted-foreground">
          Repeated wrong passwords or MFA codes pause sign-in. Clear it only after confirming it is
          really this user.
        </p>
        {unlock.isError && (
          <p className="mt-1 text-destructive">
            {unlock.error instanceof Error ? unlock.error.message : 'The lock was not cleared.'}
          </p>
        )}
      </div>
      {confirming ? (
        <div className="flex gap-2">
          <Button type="button" variant="ghost" size="sm" onClick={() => setConfirming(false)}>
            Keep lock
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={unlock.isPending}
            onClick={() => unlock.mutate()}
          >
            {unlock.isPending ? 'Clearing…' : 'Confirm clear'}
          </Button>
        </div>
      ) : (
        <Button type="button" variant="outline" size="sm" onClick={() => setConfirming(true)}>
          <LockOpen className="size-3.5" /> Clear sign-in lock
        </Button>
      )}
    </div>
  );
}

function UserTable({
  data,
  options,
  query,
  isFetching,
  onQueryChange,
  onEdit,
  onAction,
}: {
  data: UserWorkspaceResult;
  options: UserAdministrationOptions | undefined;
  query: UserWorkspaceQuery;
  isFetching: boolean;
  onQueryChange: (next: Partial<UserWorkspaceQuery>) => void;
  onEdit: (record: UserAdministrationRecord) => void;
  onAction: (record: UserAdministrationRecord, action: UserAccessAction) => void;
}) {
  const columns = useMemo<ColumnDef<UserAdministrationRecord>[]>(
    () => [
      {
        accessorKey: 'full_name',
        header: 'User',
        cell: ({ row }) => (
          <div className="flex min-w-52 items-center gap-3">
            <Avatar className="size-9">
              <AvatarFallback>{initials(row.original.full_name)}</AvatarFallback>
            </Avatar>
            <div>
              <p className="font-medium">{row.original.full_name}</p>
              <p className="text-xs text-muted-foreground">{row.original.email}</p>
              {row.original.phone || row.original.employee_id ? (
                <p className="text-xs text-muted-foreground">
                  {[
                    row.original.phone,
                    row.original.employee_id && `ID ${row.original.employee_id}`,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </p>
              ) : null}
            </div>
          </div>
        ),
      },
      {
        accessorKey: 'role_name',
        header: 'Role',
        cell: ({ row }) => (
          <div>
            <p>{row.original.role_name}</p>
            <p className="text-xs text-muted-foreground">Level {row.original.authority_level}</p>
          </div>
        ),
      },
      {
        accessorKey: 'data_scope',
        header: 'Scope',
        cell: ({ row }) => <Badge variant="outline">{scopeLabels[row.original.data_scope]}</Badge>,
      },
      {
        id: 'access',
        header: 'Branch / team access',
        cell: ({ row }) => (
          <div className="max-w-60">
            <p className="truncate text-sm">
              {row.original.data_scope === 'ORGANIZATION' ||
              row.original.data_scope === 'ALL_BRANCHES'
                ? 'All my branches'
                : row.original.branches.map((branch) => branch.name).join(', ') || 'Scope-derived'}
            </p>
            <p className="truncate text-xs text-muted-foreground">
              {row.original.teams.map((team) => team.name).join(', ') || 'No team membership'}
            </p>
          </div>
        ),
      },
      {
        accessorKey: 'active',
        header: 'Status',
        cell: ({ row }) => (
          <div className="flex flex-wrap gap-1">
            <Badge variant={row.original.active ? 'success' : 'destructive'}>
              {row.original.active ? 'Active' : 'Disabled'}
            </Badge>
            {row.original.locked ? <Badge variant="destructive">Locked</Badge> : null}
            {row.original.invited ? <Badge variant="outline">Invited</Badge> : null}
          </div>
        ),
      },
      {
        accessorKey: 'mfa_required',
        header: 'MFA',
        cell: ({ row }) => (
          <div className="flex flex-wrap gap-1">
            <Badge variant={row.original.mfa_enrolled ? 'success' : 'outline'}>
              {row.original.mfa_enrolled ? 'Enabled' : 'Not enabled'}
            </Badge>
            {row.original.mfa_required ? <Badge variant="secondary">Required</Badge> : null}
          </div>
        ),
      },
      {
        accessorKey: 'last_sign_in_at',
        header: 'Last login',
        cell: ({ row }) => (
          <span className="whitespace-nowrap text-xs text-muted-foreground">
            {row.original.last_sign_in_at ? formatDate(row.original.last_sign_in_at) : 'Never'}
          </span>
        ),
      },
      {
        id: 'action',
        header: 'Action',
        cell: ({ row }) => (
          <div onClick={(event) => event.stopPropagation()}>
            <UserRowActions
              record={row.original}
              canSetLeave={data.mode === 'USER_ADMIN'}
              onEdit={() => onEdit(row.original)}
              onAction={(action) => onAction(row.original, action)}
            />
          </div>
        ),
      },
    ],
    [data.mode, onAction, onEdit],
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
  const extraFilterCount =
    Number(Boolean(query.teamId)) +
    Number(query.scope !== 'all') +
    Number(query.sort !== 'created-desc');
  const hasFilters =
    Boolean(query.search) ||
    query.status !== 'all' ||
    Boolean(query.roleId) ||
    Boolean(query.branchId) ||
    extraFilterCount > 0;
  return (
    <Card className="sales-consultant-list-card overflow-hidden border-slate-200/90 shadow-none">
      <CardHeader className="gap-3 border-b p-4">
        <UnderlineTabs
          ariaLabel="User status filter"
          value={query.status}
          onValueChange={(value) => onQueryChange({ status: value as UserStatusFilter, page: 1 })}
          tabs={Object.entries(statusLabels).map(([value, label]) => ({
            value,
            label,
          }))}
        />
        <div className="flex flex-col gap-3 xl:flex-row xl:items-center xl:justify-between">
          <div className="relative w-full xl:max-w-sm">
            <Search className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={query.search}
              onChange={(event) => onQueryChange({ search: event.target.value, page: 1 })}
              className="bg-white pl-9 pr-8"
              maxLength={160}
              placeholder="Name, email, phone or employee ID"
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
            <Select
              value={query.roleId || 'all'}
              onValueChange={(value) =>
                onQueryChange({ roleId: value === 'all' ? '' : value, page: 1 })
              }
            >
              <SelectTrigger className="w-[175px] bg-white [&>span]:truncate">
                <SelectValue placeholder="All roles" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All roles</SelectItem>
                {options?.roles.map((role) => (
                  <SelectItem key={role.id} value={role.id}>
                    {role.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select
              value={query.branchId || 'all'}
              onValueChange={(value) =>
                onQueryChange({ branchId: value === 'all' ? '' : value, page: 1 })
              }
            >
              <SelectTrigger className="w-[175px] bg-white [&>span]:truncate">
                <SelectValue placeholder="All branches" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All branches</SelectItem>
                {options?.branches.map((branch) => (
                  <SelectItem key={branch.id} value={branch.id}>
                    {branch.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Popover>
              <PopoverTrigger asChild>
                <Button variant="outline" size="sm" className="h-9 gap-1.5 bg-white text-xs">
                  <SlidersHorizontal className="size-3.5" />
                  More filters
                  {extraFilterCount > 0 ? (
                    <Badge variant="secondary" className="rounded-full px-1.5 py-0 text-[10px]">
                      {extraFilterCount}
                    </Badge>
                  ) : null}
                </Button>
              </PopoverTrigger>
              <PopoverContent align="end" className="w-72 space-y-3 p-4">
                <label className="grid gap-1 text-xs font-medium text-label">
                  Team
                  <Select
                    value={query.teamId || 'all'}
                    onValueChange={(value) =>
                      onQueryChange({ teamId: value === 'all' ? '' : value, page: 1 })
                    }
                  >
                    <SelectTrigger className="w-full [&>span]:truncate">
                      <SelectValue placeholder="All teams" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="all">All teams</SelectItem>
                      {options?.teams.map((team) => (
                        <SelectItem key={team.id} value={team.id}>
                          {team.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </label>
                <label className="grid gap-1 text-xs font-medium text-label">
                  Data scope
                  <Select
                    value={query.scope}
                    onValueChange={(value) =>
                      onQueryChange({ scope: value as UserWorkspaceQuery['scope'], page: 1 })
                    }
                  >
                    <SelectTrigger className="w-full [&>span]:truncate">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {userScopes.map((scope) => (
                        <SelectItem key={scope} value={scope}>
                          {scope === 'all' ? 'Any data scope' : scopeLabels[scope]}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </label>
                <label className="grid gap-1 text-xs font-medium text-label">
                  Sort by
                  <Select
                    value={query.sort}
                    onValueChange={(value) =>
                      onQueryChange({ sort: value as UserWorkspaceQuery['sort'], page: 1 })
                    }
                  >
                    <SelectTrigger className="w-full [&>span]:truncate">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="created-desc">Newest</SelectItem>
                      <SelectItem value="updated-desc">Recently updated</SelectItem>
                      <SelectItem value="name-asc">Name A–Z</SelectItem>
                      <SelectItem value="role-asc">Role A–Z</SelectItem>
                    </SelectContent>
                  </Select>
                </label>
              </PopoverContent>
            </Popover>
            {hasFilters ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() =>
                  onQueryChange({
                    search: '',
                    status: 'all',
                    roleId: '',
                    branchId: '',
                    teamId: '',
                    scope: 'all',
                    sort: 'created-desc',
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
                  <TableRow
                    key={row.id}
                    className="cursor-pointer hover:bg-slate-50/80"
                    onClick={() => onEdit(row.original)}
                  >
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
                    <p className="font-medium">
                      {data.kpis.total_users === 0
                        ? 'No one added yet'
                        : 'No user matches this view'}
                    </p>
                    <p className="mt-1 text-xs text-muted-foreground">
                      {data.kpis.total_users === 0
                        ? 'People you invite appear here.'
                        : 'Change the search or filters.'}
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

export function UserWorkspace({ spec, mode }: { spec: PageSpec; mode: UserAdministrationMode }) {
  const session = useWorkspaceSession();
  const pathname = usePathname();
  const searchParameters = useSearchParams();
  const queryClient = useQueryClient();
  const [query, setQuery] = useState<UserWorkspaceQuery>(() =>
    parseUserWorkspaceQuery(searchParameters),
  );
  const [editorOpen, setEditorOpen] = useState(false);
  const [editRecord, setEditRecord] = useState<UserAdministrationRecord | null>(null);
  const [importing, setImporting] = useState(false);
  const [handover, setHandover] = useState<{ id: string; name: string } | null>(null);
  const [pendingAction, setPendingAction] = useState<{
    record: UserAdministrationRecord;
    action: UserAccessAction;
  } | null>(null);
  const debouncedSearch = useDebouncedValue(query.search, 300);
  const effectiveQuery = useMemo(
    () => ({ ...query, search: debouncedSearch }),
    [debouncedSearch, query],
  );
  const workspace = useQuery({
    queryKey: ['tenant-user-administration', ...workspaceQueryScope(session), mode, effectiveQuery],
    queryFn: () => fetchUserWorkspace(effectiveQuery, mode),
    placeholderData: keepPreviousData,
  });
  const options = useQuery({
    queryKey: ['tenant-user-administration-options', ...workspaceQueryScope(session), mode],
    queryFn: () => fetchUserAdministrationOptions(mode),
  });
  const changeQuery = useCallback(
    (next: Partial<UserWorkspaceQuery>) => {
      const updated = { ...query, ...next };
      setQuery(updated);
      replaceQueryString(pathname, toUserWorkspaceQueryString(updated));
    },
    [pathname, query],
  );
  const refresh = useCallback(
    (nextMessage: string) => {
      toast.add({
        type: 'success',
        title: nextMessage,
        description: 'The scoped directory is refreshing.',
      });
      void queryClient.invalidateQueries({ queryKey: ['tenant-user-administration'] });
      void queryClient.invalidateQueries({ queryKey: ['tenant-user-administration-options'] });
      void queryClient.invalidateQueries({ queryKey: ['role-administration'] });
    },
    [queryClient],
  );

  if (workspace.isPending) return <AdminUsersSkeleton />;
  if (workspace.isError || !workspace.data)
    return (
      <PageShell>
        <PageHeader spec={{ ...spec, primaryAction: undefined }} />
        <ErrorState
          title="User administration is unavailable"
          description="A current MFA session and the required tenant authority are needed."
          onRetry={() => void workspace.refetch()}
          retrying={workspace.isFetching}
        />
      </PageShell>
    );

  return (
    <PageShell>
      <UserRealtimeBridge organizationId={workspace.data.organization_id} />
      <PageHeader
        spec={{ ...spec, primaryAction: undefined }}
        actions={
          <>
            <div className="shrink-0">
              <Button
                disabled={!options.data || options.data.roles.length === 0}
                onClick={() => {
                  setEditRecord(null);
                  setEditorOpen(true);
                }}
              >
                <Plus className="size-4" />
                {mode === 'CLIENT_ADMIN_BOOTSTRAP' ? 'Invite Client Admin' : 'Invite user'}
              </Button>
            </div>
            {mode === 'USER_ADMIN' ? (
              <Button
                variant="outline"
                className="shrink-0"
                disabled={!options.data || options.data.roles.length === 0}
                onClick={() => setImporting(true)}
              >
                <Upload className="size-4" />
                Add many
              </Button>
            ) : null}
          </>
        }
      />
      {options.isError && (
        <Alert variant="destructive">
          <AlertTitle>Assignment options unavailable</AlertTitle>
          <AlertDescription>
            Invitations and edits are paused until roles, branches and teams can be loaded.
          </AlertDescription>
        </Alert>
      )}
      {mode === 'USER_ADMIN' ? (
        <WorkWithoutOwnerCard scopeKey={workspaceQueryScope(session)} onDone={refresh} />
      ) : null}
      <UserSummary
        kpis={workspace.data.kpis}
        mode={mode}
        status={query.status}
        onStatus={(next) => changeQuery({ status: next, page: 1 })}
      />
      <UserTable
        data={workspace.data}
        options={options.data}
        query={query}
        isFetching={workspace.isFetching}
        onQueryChange={changeQuery}
        onEdit={(record) => {
          setEditRecord(record);
          setEditorOpen(true);
        }}
        onAction={(record, action) => setPendingAction({ record, action })}
      />
      {pendingAction ? (
        <UserAccessActionDialog
          key={`${pendingAction.record.id}-${pendingAction.action}`}
          action={pendingAction.action}
          record={pendingAction.record}
          mode={mode}
          onClose={() => setPendingAction(null)}
          onDone={(nextMessage) => {
            setPendingAction(null);
            refresh(nextMessage);
          }}
        />
      ) : null}
      {importing && options.data ? (
        <UserImportDialog
          options={options.data}
          scopesFor={(roleKey) =>
            scopesForRole(roleKey, options.data, mode, null).map(({ value }) => value)
          }
          onClose={() => setImporting(false)}
          onChanged={() => refresh('Invitations sent')}
        />
      ) : null}
      {editorOpen && options.data && (
        <UserEditorDialog
          key={editRecord?.id ?? 'new-user'}
          record={editRecord}
          mode={mode}
          options={options.data}
          onClose={() => {
            setEditorOpen(false);
            setEditRecord(null);
          }}
          onSaved={refresh}
          onAccessChanged={(record) =>
            void fetchOpenWork(record.id, true)
              .then((work) => {
                if (work.total) setHandover({ id: record.id, name: record.full_name });
              })
              // The Users page lists the same work, so a failed look-up loses nothing.
              .catch(() => undefined)
          }
        />
      )}
      {handover ? (
        <HandoverDialog
          userId={handover.id}
          userName={handover.name}
          onlyOutOfReach
          onClose={() => setHandover(null)}
          onDone={(nextMessage) => {
            setHandover(null);
            refresh(nextMessage);
          }}
        />
      ) : null}
    </PageShell>
  );
}
