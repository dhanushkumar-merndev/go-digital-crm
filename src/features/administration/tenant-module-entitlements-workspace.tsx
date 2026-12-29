'use client';

import { ErrorState } from '@/components/shared/page-states';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Blocks,
  Building2,
  CheckCircle2,
  PackageX,
  PowerOff,
  Settings2,
  Users,
} from 'lucide-react';
import { useState } from 'react';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { KpiGrid } from '@/components/shared/kpi-grid';
import { SegmentBar, type Segment } from '@/components/shared/meter';
import { cn } from '@/lib/utils';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { TenantModuleEntitlementsSkeleton } from '@/components/skeletons';
import { isCoreModule } from '@/config/navigation/modules';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import { Switch } from '@/components/ui/switch';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { toast } from '@/components/ui/toast';
import { ReasonDialog } from '@/features/platform/reason-dialog';
import type { Metric, PageSpec } from '@/lib/domain';
import {
  fetchTenantModuleAccess,
  setRoleModuleAccess,
  setTenantModuleEnabled,
  type ModuleAccessLevel,
  type TenantModule,
  type TenantModuleAccess,
} from './tenant-module-entitlements-api';

const statusText: Record<TenantModule['status'], string> = {
  ENABLED: 'Enabled',
  TURNED_OFF: 'Turned off',
  DISABLED: 'Not in plan',
  EXPIRED: 'Expired',
  NOT_CONFIGURED: 'Not in plan',
};

function statusVariant(status: TenantModule['status']) {
  if (status === 'ENABLED') return 'success' as const;
  if (status === 'EXPIRED') return 'destructive' as const;
  if (status === 'TURNED_OFF') return 'warning' as const;
  return 'secondary' as const;
}

const levelText: Record<ModuleAccessLevel | 'PARTIAL', string> = {
  NONE: 'No access',
  VIEW: 'View',
  MANAGE: 'Manage',
  PARTIAL: 'Custom mix',
};

/** How many roles manage, view, partly reach or cannot reach the module. */
function roleAccessSegments(module: TenantModule): Segment[] {
  const count = (level: string) => module.roles.filter((role) => role.level === level).length;
  return [
    { label: 'Manage', value: count('MANAGE'), tone: 'good' },
    { label: 'View', value: count('VIEW'), tone: 'info' },
    { label: 'Mixed', value: count('PARTIAL'), tone: 'warn' },
    { label: 'None', value: count('NONE'), tone: 'muted' },
  ];
}

function formatDate(value: string | null) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? null
    : new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium' }).format(date);
}

/**
 * Which roles reach one module, and at what level. Changing a built-in role changes it for
 * this dealership only; Roles & Permissions shows the difference and resets it.
 */
function ModuleAccessSheet({
  module,
  roles,
  onClose,
  onChanged,
}: {
  module: TenantModule;
  roles: TenantModuleAccess['roles'];
  onClose: () => void;
  onChanged: () => void;
}) {
  const [pending, setPending] = useState<{
    roleId: string;
    name: string;
    level: ModuleAccessLevel;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const levels = new Map(module.roles.map((entry) => [entry.role_id, entry.level]));

  return (
    <Sheet open onOpenChange={(open) => !open && onClose()}>
      <SheetContent side="right" className="flex w-full flex-col gap-4 p-6 sm:max-w-xl">
        <SheetHeader>
          <SheetTitle>{module.name} access</SheetTitle>
          <SheetDescription>
            View lets a role open this module&apos;s records. Manage adds creating, editing and
            workflow actions. Each user still sees only their own branch scope.
          </SheetDescription>
        </SheetHeader>
        <div className="min-h-0 flex-1 overflow-y-auto rounded-md border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Role</TableHead>
                <TableHead className="w-44">Access</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {roles.map((role) => {
                const level = levels.get(role.id) ?? 'NONE';
                return (
                  <TableRow key={role.id}>
                    <TableCell>
                      <p className="text-sm font-medium">{role.name}</p>
                      <p className="text-xs text-muted-foreground">
                        {role.system_role ? 'Built-in role' : 'Custom role'}
                      </p>
                    </TableCell>
                    <TableCell>
                      {role.can_edit ? (
                        <Select
                          value={level === 'PARTIAL' ? undefined : level}
                          onValueChange={(value) =>
                            setPending({
                              roleId: role.id,
                              name: role.name,
                              level: value as ModuleAccessLevel,
                            })
                          }
                        >
                          <SelectTrigger
                            className="h-8 [&>span]:truncate"
                            aria-label={`${role.name} access`}
                          >
                            <SelectValue placeholder={levelText.PARTIAL} />
                          </SelectTrigger>
                          <SelectContent>
                            {(['NONE', 'VIEW', 'MANAGE'] as const).map((value) => (
                              <SelectItem key={value} value={value}>
                                {levelText[value]}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      ) : (
                        <Badge variant={level === 'NONE' ? 'outline' : 'secondary'}>
                          {levelText[level]}
                        </Badge>
                      )}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
        <p className="text-xs text-muted-foreground">
          A change to a built-in role is for your dealership only. Reset it to the default on Roles
          &amp; Permissions.
        </p>
      </SheetContent>
      {pending ? (
        <ReasonDialog
          open
          onOpenChange={(open) => {
            if (!open) {
              setPending(null);
              setError(null);
            }
          }}
          title={`${levelText[pending.level]} · ${module.name}`}
          description={`${pending.name} gets ${levelText[pending.level].toLowerCase()} on ${module.name}. Users with this role see the change at their next page load.`}
          confirmLabel="Change access"
          error={error}
          onConfirm={async (reason) => {
            try {
              await setRoleModuleAccess({
                roleId: pending.roleId,
                moduleKey: module.module_key,
                level: pending.level,
                reason,
              });
              toast.add({ type: 'success', title: 'Access changed', description: pending.name });
              setPending(null);
              setError(null);
              onChanged();
            } catch (caught) {
              setError(
                caught instanceof Error ? caught.message : 'The access could not be changed.',
              );
            }
          }}
        />
      ) : null}
    </Sheet>
  );
}

export function TenantModuleEntitlementsWorkspace({ spec }: { spec: PageSpec }) {
  const session = useWorkspaceSession();
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: ['tenant-module-access', ...workspaceQueryScope(session)],
    queryFn: ({ signal }) => fetchTenantModuleAccess(signal),
    staleTime: 60_000,
  });
  const [openModule, setOpenModule] = useState<string | null>(null);
  const [switching, setSwitching] = useState<TenantModule | null>(null);
  const [switchError, setSwitchError] = useState<string | null>(null);

  function refresh() {
    void queryClient.invalidateQueries({ queryKey: ['tenant-module-access'] });
    // The sidebar reads the tenant's turned-off modules.
    void queryClient.invalidateQueries({ queryKey: ['my-disabled-modules'] });
    void queryClient.invalidateQueries({ queryKey: ['role-administration'] });
  }

  if (query.isPending) return <TenantModuleEntitlementsSkeleton />;
  if (query.isError || !query.data)
    return (
      <PageShell>
        <PageHeader spec={{ ...spec, primaryAction: undefined }} />
        <ErrorState
          title="Module access is unavailable"
          description="This page needs organization-wide Client Admin access with MFA."
          onRetry={() => void query.refetch()}
          retrying={query.isFetching}
        />
      </PageShell>
    );

  const { modules, roles } = query.data;
  const count = (statuses: TenantModule['status'][]) =>
    modules.filter((module) => statuses.includes(module.status)).length;
  const metrics: Metric[] = [
    {
      label: 'Enabled modules',
      value: count(['ENABLED']).toLocaleString('en-IN'),
      icon: CheckCircle2,
    },
    { label: 'Turned off', value: count(['TURNED_OFF']).toLocaleString('en-IN'), icon: PowerOff },
    {
      label: 'Not in plan',
      value: count(['DISABLED', 'NOT_CONFIGURED', 'EXPIRED']).toLocaleString('en-IN'),
      icon: PackageX,
    },
    { label: 'Modules', value: modules.length.toLocaleString('en-IN'), icon: Blocks },
  ];
  const selected = modules.find((module) => module.module_key === openModule) ?? null;

  return (
    <div className="mx-auto w-full space-y-5">
      <PageHeader
        spec={{ ...spec, primaryAction: undefined }}
        description="Turn plan modules on or off for the dealership, and choose which roles can view or manage each one."
      />
      <KpiGrid metrics={metrics} />
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        {modules.map((module) => {
          const validUntil = formatDate(module.valid_until);
          const core = isCoreModule(module.module_key);
          const canSwitch = module.platform_enabled && !core;
          return (
            <Card
              key={module.module_key}
              className={cn('shadow-none', module.status !== 'ENABLED' && 'bg-muted/30 opacity-80')}
            >
              <CardHeader className="flex flex-row items-start justify-between gap-3 space-y-0">
                <div className="space-y-1">
                  <CardTitle className="text-base">{module.name}</CardTitle>
                  <CardDescription className="flex flex-wrap items-center gap-2">
                    <Badge variant={statusVariant(module.status)}>
                      {statusText[module.status]}
                    </Badge>
                    {validUntil ? <span className="text-xs">Plan until {validUntil}</span> : null}
                  </CardDescription>
                </div>
                <Switch
                  aria-label={`${module.name} ${module.status === 'ENABLED' ? 'on' : 'off'}`}
                  checked={module.status === 'ENABLED'}
                  disabled={!canSwitch}
                  onCheckedChange={() => {
                    setSwitchError(null);
                    setSwitching(module);
                  }}
                />
              </CardHeader>
              <CardContent className="space-y-3">
                <div className="flex items-center gap-4 text-sm">
                  <span className="flex items-center gap-1.5">
                    <Users className="size-4 text-muted-foreground" />
                    <span className="font-semibold tabular-nums">{module.users_with_access}</span>
                    <span className="text-muted-foreground">users</span>
                  </span>
                  <span className="flex items-center gap-1.5">
                    <Building2 className="size-4 text-muted-foreground" />
                    <span className="font-semibold tabular-nums">{module.branches}</span>
                    <span className="text-muted-foreground">branches</span>
                  </span>
                </div>
                <div className="space-y-1">
                  <p className="text-xs font-medium text-muted-foreground">Role access</p>
                  <SegmentBar segments={roleAccessSegments(module)} />
                </div>
                {!canSwitch ? (
                  <p className="text-xs text-muted-foreground">
                    {core
                      ? 'The core of the CRM. It is always on.'
                      : 'Not part of your plan. Ask Go Digital Marketing to add it.'}
                  </p>
                ) : null}
                <Button
                  variant="outline"
                  size="sm"
                  className="w-full"
                  onClick={() => setOpenModule(module.module_key)}
                >
                  <Settings2 className="size-4" /> Configure access
                </Button>
              </CardContent>
            </Card>
          );
        })}
        {!modules.length ? (
          <Card className="shadow-none md:col-span-2 min-w-0 xl:col-span-3">
            <CardContent className="flex h-28 items-center justify-center gap-2 text-sm text-muted-foreground">
              <Users className="size-4" /> No modules are available for this dealership.
            </CardContent>
          </Card>
        ) : null}
      </div>
      {selected ? (
        <ModuleAccessSheet
          module={selected}
          roles={roles}
          onClose={() => setOpenModule(null)}
          onChanged={refresh}
        />
      ) : null}
      {switching ? (
        <ReasonDialog
          open
          onOpenChange={(open) => !open && setSwitching(null)}
          title={`${switching.status === 'ENABLED' ? 'Turn off' : 'Turn on'} ${switching.name}`}
          description={
            switching.status === 'ENABLED'
              ? `${switching.name} disappears for every user and its work is refused. Bookings no longer wait for it. Its records stay and come back when you turn it on again.`
              : `${switching.name} comes back for every role that has access to it.`
          }
          confirmLabel={switching.status === 'ENABLED' ? 'Turn off' : 'Turn on'}
          destructive={switching.status === 'ENABLED'}
          error={switchError}
          onConfirm={async (reason) => {
            try {
              await setTenantModuleEnabled({
                moduleKey: switching.module_key,
                enabled: switching.status !== 'ENABLED',
                reason,
              });
              setSwitching(null);
              refresh();
            } catch (caught) {
              setSwitchError(
                caught instanceof Error ? caught.message : 'The module could not be changed.',
              );
            }
          }}
        />
      ) : null}
    </div>
  );
}
