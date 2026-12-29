'use client';

import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Blocks,
  CalendarClock,
  CheckCircle2,
  PauseCircle,
  Search,
  ShieldAlert,
  ShieldCheck,
} from 'lucide-react';
import Link from 'next/link';
import { usePathname, useSearchParams } from 'next/navigation';
import { useState } from 'react';
import { KpiGrid } from '@/components/shared/kpi-grid';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { TablePagination } from '@/components/shared/table-pagination';
import { ModuleWorkspaceSkeleton } from '@/components/skeletons';
import { isCoreModule } from '@/config/navigation/modules';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { DatePickerInput } from '@/components/ui/date-picker-input';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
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
import { UnderlineTabs } from '@/components/shared/underline-tabs';
import { toast } from '@/components/ui/toast';
import { useDebouncedValue } from '@/hooks/use-debounced-value';
import type { Metric, PageSpec } from '@/lib/domain';
import { replaceQueryString } from '@/lib/navigation/replace-query-string';
import {
  entitlementErrorMessages,
  fetchEntitlementPage,
  fetchPlatformModuleWorkspace,
  setPlatformModuleActive,
  setTenantModuleEntitlement,
  type EntitlementQuery,
  type EntitlementRow,
  type ModuleStatusFilter,
  type PlatformModuleWorkspace,
} from './module-workspace-api';
import { platformErrorText, ReasonDialog } from './reason-dialog';

const dateFormat = new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium' });
type View = 'catalog' | 'tenants';

/** The platform catalog: which modules exist at all. Turning one off hides it everywhere. */
function ModuleCatalog() {
  const [searchInput, setSearchInput] = useState('');
  const search = useDebouncedValue(searchInput, 300);
  const [status, setStatus] = useState<ModuleStatusFilter>('ALL');
  const [page, setPage] = useState(1);
  const [confirming, setConfirming] = useState<PlatformModuleWorkspace['records'][number] | null>(
    null,
  );
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: ['platform-module-workspace', page, search, status],
    queryFn: ({ signal }) => fetchPlatformModuleWorkspace({ page, search, status, signal }),
    staleTime: 60_000,
    placeholderData: keepPreviousData,
  });
  const mutation = useMutation({
    meta: { toast: false },
    mutationFn: setPlatformModuleActive,
    onSuccess: (result) => {
      toast.add({
        type: 'success',
        title: result.active ? 'Module enabled' : 'Module disabled',
        description: 'The platform catalog change was recorded in the audit log.',
      });
      setConfirming(null);
      void queryClient.invalidateQueries({ queryKey: ['platform-module-workspace'] });
      void queryClient.invalidateQueries({ queryKey: ['platform-entitlements'] });
    },
    onError: () =>
      toast.add({
        type: 'error',
        title: 'Module update failed',
        description: 'Try again. If it keeps failing, sign out and in again.',
      }),
  });
  const result = query.data;
  if (query.isPending) return <ModuleWorkspaceSkeleton />;
  if (query.isError || !result)
    return (
      <ErrorState
        title="Modules could not be loaded"
        description="Try again. If it keeps failing, sign out and in again."
        onRetry={() => void query.refetch()}
      />
    );
  const metrics: Metric[] = [
    {
      label: 'Total modules',
      value: result.kpis.total_modules.toLocaleString('en-IN'),
      icon: Blocks,
    },
    {
      label: 'Active modules',
      value: result.kpis.active_modules.toLocaleString('en-IN'),
      icon: CheckCircle2,
      tone: 'success',
    },
    {
      label: 'Disabled modules',
      value: result.kpis.inactive_modules.toLocaleString('en-IN'),
      icon: PauseCircle,
    },
    {
      label: 'Plan assignments',
      value: result.kpis.plan_assignments.toLocaleString('en-IN'),
      icon: ShieldCheck,
    },
    {
      label: 'Switched on',
      value: result.kpis.enabled_entitlements.toLocaleString('en-IN'),
      helper: 'Dealership × module',
    },
  ];
  return (
    <>
      <KpiGrid metrics={metrics} />
      <Card className="overflow-hidden shadow-none">
        <CardHeader className="border-b p-4">
          <div className="flex flex-col gap-3 md:flex-row md:items-center">
            <div className="relative flex-1 md:max-w-sm">
              <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={searchInput}
                onChange={(event) => {
                  setSearchInput(event.target.value);
                  setPage(1);
                }}
                className="pl-9"
                placeholder="Search module name or key"
                aria-label="Search modules"
              />
            </div>
            <Select
              value={status}
              onValueChange={(value) => {
                setStatus(value as ModuleStatusFilter);
                setPage(1);
              }}
            >
              <SelectTrigger className="md:w-48" aria-label="Status">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="ALL">All status</SelectItem>
                <SelectItem value="ACTIVE">Active</SelectItem>
                <SelectItem value="INACTIVE">Disabled</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </CardHeader>
        <CardContent
          className={query.isFetching ? 'overflow-x-auto p-0 opacity-65' : 'overflow-x-auto p-0'}
        >
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Module</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Plans</TableHead>
                <TableHead>Dealerships</TableHead>
                <TableHead>Usage · 30 days</TableHead>
                <TableHead className="text-right">Availability</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {result.records.map((module) => (
                <TableRow key={module.id}>
                  <TableCell>
                    <p className="font-medium">{module.name}</p>
                    <p className="font-mono text-xs text-muted-foreground">{module.module_key}</p>
                  </TableCell>
                  <TableCell>
                    <Badge variant={module.active ? 'success' : 'destructive'}>
                      {module.active ? 'Active' : 'Disabled'}
                    </Badge>
                  </TableCell>
                  <TableCell>{module.plan_count}</TableCell>
                  <TableCell>
                    {module.enabled_tenant_count} enabled{' '}
                    <span className="text-muted-foreground">
                      / {module.tenant_count} configured
                    </span>
                  </TableCell>
                  <TableCell>{module.usage_last_30_days.toLocaleString('en-IN')}</TableCell>
                  <TableCell className="text-right">
                    {isCoreModule(module.module_key) ? (
                      <span className="text-xs text-muted-foreground">Always on</span>
                    ) : (
                      <Button
                        variant={module.active ? 'outline' : 'default'}
                        size="sm"
                        disabled={mutation.isPending}
                        onClick={() => setConfirming(module)}
                      >
                        {module.active ? 'Disable' : 'Enable'}
                      </Button>
                    )}
                  </TableCell>
                </TableRow>
              ))}
              {!result.records.length ? (
                <TableRow>
                  <TableCell
                    colSpan={6}
                    className="py-10 text-center text-sm text-muted-foreground"
                  >
                    No modules match these filters.
                  </TableCell>
                </TableRow>
              ) : null}
            </TableBody>
          </Table>
          <TablePagination page={page} pageSize={25} total={result.total} onPageChange={setPage} />
        </CardContent>
      </Card>
      <Dialog open={confirming !== null} onOpenChange={(open) => !open && setConfirming(null)}>
        <DialogContent size="sm">
          <DialogHeader>
            <DialogTitle>
              {confirming?.active ? 'Disable' : 'Enable'} {confirming?.name} for the platform?
            </DialogTitle>
            <DialogDescription>
              {confirming?.active
                ? `Every dealership loses this module's pages, including the ${confirming.enabled_tenant_count} that have it enabled. Their data is kept and comes back when you enable it again.`
                : 'Dealerships that have it enabled get the module back. Others still need it turned on in Dealership entitlements.'}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirming(null)}>
              Cancel
            </Button>
            <Button
              variant={confirming?.active ? 'destructive' : 'default'}
              disabled={mutation.isPending || !confirming}
              onClick={() =>
                confirming &&
                mutation.mutate({
                  moduleId: confirming.id,
                  active: !confirming.active,
                  requestId: crypto.randomUUID(),
                })
              }
            >
              {mutation.isPending
                ? 'Saving…'
                : confirming?.active
                  ? 'Disable module'
                  : 'Enable module'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

/** Dealership × module: what each tenant has, against its plan. */
function TenantEntitlements({
  initialSearch,
  modules,
  onSearchChange,
}: {
  initialSearch: string;
  modules: Array<{ id: string; name: string }>;
  onSearchChange: (search: string) => void;
}) {
  const queryClient = useQueryClient();
  const [query, setQuery] = useState<EntitlementQuery>({
    search: initialSearch,
    moduleId: null,
    overridesOnly: false,
    page: 1,
    pageSize: 25,
  });
  const search = useDebouncedValue(query.search, 300);
  const requestQuery = { ...query, search };
  const page = useQuery({
    queryKey: ['platform-entitlements', requestQuery],
    queryFn: ({ signal }) => fetchEntitlementPage(requestQuery, signal),
    placeholderData: keepPreviousData,
  });
  const [target, setTarget] = useState<EntitlementRow | null>(null);
  const [validUntil, setValidUntil] = useState('');
  const [tomorrow] = useState(() => new Date(Date.now() + 86_400_000).toISOString().slice(0, 10));
  const [error, setError] = useState<string | null>(null);
  const change = (next: Partial<EntitlementQuery>) =>
    setQuery((current) => ({ ...current, page: 1, ...next }));

  if (page.isPending) return <ModuleWorkspaceSkeleton />;
  if (page.isError || !page.data)
    return (
      <ErrorState
        title="Modules could not be loaded"
        description="Try again. If it keeps failing, sign out and in again."
        onRetry={() => void page.refetch()}
      />
    );
  const data = page.data;
  const metrics: Metric[] = [
    {
      label: 'Enabled',
      value: data.kpis.enabled.toLocaleString('en-IN'),
      icon: CheckCircle2,
      tone: 'success',
    },
    {
      label: 'Different from plan',
      value: data.kpis.overrides.toLocaleString('en-IN'),
      helper: 'Turned on or off by hand',
      icon: ShieldAlert,
      tone: data.kpis.overrides ? 'warning' : 'default',
    },
    {
      label: 'Ending in 30 days',
      value: data.kpis.expiring_30_days.toLocaleString('en-IN'),
      icon: CalendarClock,
    },
    {
      label: 'Dealerships without a plan',
      value: data.kpis.without_plan.toLocaleString('en-IN'),
      icon: Blocks,
    },
  ];

  return (
    <>
      <KpiGrid metrics={metrics} />
      <Card className="overflow-hidden shadow-none">
        <CardHeader className="border-b p-4">
          <div className="flex flex-col gap-3 lg:flex-row lg:items-center">
            <div className="relative flex-1 lg:max-w-sm">
              <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={query.search}
                onChange={(event) => {
                  change({ search: event.target.value });
                  onSearchChange(event.target.value);
                }}
                className="pl-9"
                placeholder="Search dealership"
                aria-label="Search dealerships"
              />
            </div>
            <Select
              value={query.moduleId ?? 'all'}
              onValueChange={(value) => change({ moduleId: value === 'all' ? null : value })}
            >
              <SelectTrigger className="lg:w-52" aria-label="Module">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All modules</SelectItem>
                {modules.map((module) => (
                  <SelectItem key={module.id} value={module.id}>
                    {module.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <label className="flex items-center gap-2 text-sm">
              <Checkbox
                checked={query.overridesOnly}
                onCheckedChange={(checked) => change({ overridesOnly: checked === true })}
              />
              Only differences from plan
            </label>
          </div>
        </CardHeader>
        <CardContent
          className={page.isFetching ? 'overflow-x-auto p-0 opacity-65' : 'overflow-x-auto p-0'}
        >
          {data.rows.length ? (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Dealership</TableHead>
                  <TableHead>Plan</TableHead>
                  <TableHead>Module</TableHead>
                  <TableHead>Enabled</TableHead>
                  <TableHead>Usage · 30 days</TableHead>
                  <TableHead>Changed</TableHead>
                  <TableHead className="text-right">
                    <span className="sr-only">Action</span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.rows.map((row) => (
                  <TableRow key={`${row.organization_id}:${row.module_id}`}>
                    <TableCell>
                      <Link
                        className="font-medium text-blue-700 hover:underline"
                        href={`/super-admin/dealerships/${row.organization_id}`}
                      >
                        {row.organization_name}
                      </Link>
                    </TableCell>
                    <TableCell>
                      {row.plan_name ?? <span className="text-muted-foreground">No plan</span>}
                    </TableCell>
                    <TableCell>
                      <p>{row.module_name}</p>
                      {!row.catalog_active ? (
                        <p className="text-xs text-destructive">Off for the whole platform</p>
                      ) : null}
                    </TableCell>
                    <TableCell>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge variant={row.enabled ? 'success' : 'secondary'}>
                          {row.enabled ? 'On' : 'Off'}
                        </Badge>
                        {row.overridden ? (
                          <Badge variant="warning" title={row.override_reason ?? undefined}>
                            {row.in_plan ? 'Plan has it' : 'Not in plan'}
                          </Badge>
                        ) : null}
                        {row.enabled && row.valid_until ? (
                          <span className="text-xs text-muted-foreground">
                            until {dateFormat.format(new Date(row.valid_until))}
                          </span>
                        ) : null}
                      </div>
                    </TableCell>
                    <TableCell>{row.usage_30_days.toLocaleString('en-IN')}</TableCell>
                    <TableCell className="text-xs text-muted-foreground">
                      {row.updated_by
                        ? `${row.updated_by} · ${row.updated_at ? dateFormat.format(new Date(row.updated_at)) : ''}`
                        : '—'}
                    </TableCell>
                    <TableCell className="text-right">
                      {isCoreModule(row.module_key) ? (
                        <span className="text-xs text-muted-foreground">Always on</span>
                      ) : (
                        <Button
                          size="sm"
                          variant={row.enabled ? 'outline' : 'default'}
                          onClick={() => {
                            setTarget(row);
                            setValidUntil('');
                            setError(null);
                          }}
                        >
                          {row.enabled ? 'Turn off' : 'Turn on'}
                        </Button>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          ) : (
            <EmptyState
              title="Nothing matches"
              description={
                query.overridesOnly
                  ? 'Every dealership matches its plan.'
                  : 'Try another dealership name or module.'
              }
            />
          )}
          <TablePagination
            page={query.page}
            pageSize={query.pageSize}
            total={data.total}
            onPageChange={(next) => setQuery((current) => ({ ...current, page: next }))}
          />
        </CardContent>
      </Card>
      <ReasonDialog
        key={target ? `${target.organization_id}:${target.module_id}` : 'closed'}
        open={target !== null}
        onOpenChange={(open) => !open && setTarget(null)}
        title={target ? `${target.enabled ? 'Turn off' : 'Turn on'} ${target.module_name}` : ''}
        description={
          target ? (
            target.enabled ? (
              <>
                <span className="font-medium text-foreground">{target.organization_name}</span>{' '}
                loses this module&apos;s pages, and the server refuses its work too. Its data is
                kept, and bookings no longer wait for it.
              </>
            ) : (
              <>
                <span className="font-medium text-foreground">{target.organization_name}</span> gets
                this module
                {target.in_plan ? '' : ', although its plan does not include it'}.
              </>
            )
          ) : (
            ''
          )
        }
        confirmLabel={target?.enabled ? 'Turn off' : 'Turn on'}
        destructive={target?.enabled}
        error={error}
        onConfirm={async (reason) => {
          if (!target) return;
          try {
            await setTenantModuleEntitlement({
              organizationId: target.organization_id,
              moduleId: target.module_id,
              enabled: !target.enabled,
              validUntil:
                !target.enabled && validUntil
                  ? new Date(`${validUntil}T23:59:59`).toISOString()
                  : null,
              reason,
            });
            toast.add({ type: 'success', title: 'Module saved' });
            setTarget(null);
            void queryClient.invalidateQueries({ queryKey: ['platform-entitlements'] });
            void queryClient.invalidateQueries({ queryKey: ['platform-module-workspace'] });
          } catch (failure) {
            setError(platformErrorText(failure, entitlementErrorMessages));
          }
        }}
      >
        {target && !target.enabled ? (
          <div className="grid gap-1.5">
            <Label htmlFor="entitlement-until">Ends on (optional)</Label>
            <DatePickerInput
              id="entitlement-until"
              value={validUntil}
              min={tomorrow}
              placeholder="No end date"
              onChange={setValidUntil}
            />
            <span className="text-xs text-muted-foreground">
              For a trial. Leave empty to keep it on.
            </span>
          </div>
        ) : null}
      </ReasonDialog>
    </>
  );
}

export function ModuleWorkspace({ spec }: { spec: PageSpec }) {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const [view, setView] = useState<View>(
    searchParams.get('view') === 'tenants' ? 'tenants' : 'catalog',
  );
  const initialSearch = (searchParams.get('q') ?? '').slice(0, 120);
  // The module list for the filter comes from the catalog query (first page is all modules).
  const catalog = useQuery({
    queryKey: ['platform-module-workspace', 1, '', 'ALL'],
    queryFn: ({ signal }) =>
      fetchPlatformModuleWorkspace({ page: 1, search: '', status: 'ALL', signal }),
    staleTime: 60_000,
  });
  const sync = (nextView: View, search?: string) => {
    const params = new URLSearchParams();
    if (nextView === 'tenants') params.set('view', 'tenants');
    if (nextView === 'tenants' && search) params.set('q', search);
    replaceQueryString(pathname, params.toString());
  };

  return (
    <PageShell>
      <PageHeader
        spec={{ ...spec, primaryAction: undefined }}
        description="The module catalog, and which modules each dealership has. Off means the pages go and the server refuses the work; data is never deleted."
      />
      <UnderlineTabs
        ariaLabel="Modules views"
        value={view}
        onValueChange={(value) => {
          setView(value as View);
          sync(value as View, initialSearch);
        }}
        tabs={[
          { value: 'catalog', label: 'Module catalog' },
          { value: 'tenants', label: 'By dealership' },
        ]}
      />
      {view === 'catalog' ? (
        <ModuleCatalog />
      ) : (
        <TenantEntitlements
          initialSearch={initialSearch}
          modules={(catalog.data?.records ?? []).map((module) => ({
            id: module.id,
            name: module.name,
          }))}
          onSearchChange={(search) => sync('tenants', search)}
        />
      )}
      <Card className="shadow-none">
        <CardHeader>
          <CardTitle className="text-base">How modules reach a dealership</CardTitle>
          <CardDescription>
            A module shows in a dealership when it is on in the catalog and on for that dealership.
            Assigning a plan can copy the plan&apos;s modules; after that, changes here are kept as
            differences from the plan. Inside an enabled module, the dealership&apos;s Client Admin
            decides who can use it.
          </CardDescription>
        </CardHeader>
      </Card>
    </PageShell>
  );
}
