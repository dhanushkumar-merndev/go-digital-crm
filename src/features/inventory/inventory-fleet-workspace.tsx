'use client';

import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  CalendarClock,
  CarFront,
  CheckCircle2,
  FileWarning,
  MoreHorizontal,
  PackagePlus,
  Route,
  Search,
  TriangleAlert,
  Wrench,
} from 'lucide-react';
import { useState } from 'react';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { CatalogThumbnail } from '@/components/shared/catalog-thumbnail';
import { ErrorWithFix } from '@/components/shared/error-with-fix';
import {
  FormDialog,
  FormDialogCheckbox,
  FormDialogField,
  FormDialogSection,
} from '@/components/shared/form-dialog';
import { KpiGrid } from '@/components/shared/kpi-grid';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { ErrorState } from '@/components/shared/page-states';
import { TablePagination } from '@/components/shared/table-pagination';
import { UnderlineTabs } from '@/components/shared/underline-tabs';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { DatePickerInput } from '@/components/ui/date-picker-input';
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
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Textarea } from '@/components/ui/textarea';
import { toast } from '@/components/ui/toast';
import { useDebouncedValue } from '@/hooks/use-debounced-value';
import type { PageSpec } from '@/lib/domain';
import { humanizeEnum } from '@/lib/format';
import { resolveEntityImageUrl, useCatalogCoverUrls, useObjectImageUrls } from '@/lib/media-urls';
import { cn } from '@/lib/utils';
import { fallbackVehicleImage } from '@/lib/vehicle-image';
import { fetchInventoryBranches, fetchStockUnitPage } from './inventory-api';
import {
  assignFleetCar,
  fetchFleetCandidates,
  fetchFleetCarDrives,
  fetchFleetPage,
  fleetConditions,
  fleetErrorText,
  fleetFuelLevels,
  fleetViews,
  moveStockUnitToFleet,
  releaseFleetCarDrives,
  retireFleetVehicle,
  updateFleetVehicle,
  type FleetFields,
  type FleetQuery,
  type FleetRow,
  type FleetView,
} from './inventory-fleet-api';
import { parseInventoryQuery } from './inventory-query';

const viewLabels: Record<FleetView, string> = {
  ACTIVE: 'All fleet cars',
  READY: 'Ready',
  ATTENTION: 'Needs attention',
  ON_DRIVE: 'On a drive',
  RETIRED: 'Retired',
};

const conditionVariant: Record<FleetRow['condition'], 'success' | 'warning' | 'destructive'> = {
  READY: 'success',
  NEEDS_CLEANING: 'warning',
  IN_SERVICE: 'warning',
  DAMAGED: 'destructive',
};

function shortDate(value: string | null) {
  if (!value) return '—';
  return new Date(value).toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
}

export function TestDriveFleetWorkspace({ spec }: { spec: PageSpec }) {
  const session = useWorkspaceSession();
  const scope = workspaceQueryScope(session);
  const queryClient = useQueryClient();
  const [query, setQuery] = useState<FleetQuery>({
    view: 'ACTIVE',
    branchId: '',
    search: '',
    page: 1,
    pageSize: 25,
  });
  const [searchText, setSearchText] = useState('');
  const search = useDebouncedValue(searchText, 300);
  const effective = { ...query, search, page: search === query.search ? query.page : 1 };
  const [editing, setEditing] = useState<FleetRow | null>(null);
  const [retiring, setRetiring] = useState<FleetRow | null>(null);
  const [adding, setAdding] = useState(false);

  const branches = useQuery({
    queryKey: ['inventory-branches', ...scope],
    queryFn: ({ signal }) => fetchInventoryBranches(signal),
    staleTime: 5 * 60_000,
  });
  const page = useQuery({
    queryKey: ['inventory-fleet', ...scope, effective],
    queryFn: ({ signal }) => fetchFleetPage(effective, signal),
    placeholderData: keepPreviousData,
    meta: { toast: false },
  });
  const rows = page.data?.rows ?? [];
  const coverUrls = useCatalogCoverUrls(rows.map((row) => row.cover_image_id)).data;
  const objectUrls = useObjectImageUrls(rows.map((row) => row.photo_object_file_id)).data;
  const change = (next: Partial<FleetQuery>) => setQuery({ ...effective, page: 1, ...next });
  const refresh = () => void queryClient.invalidateQueries({ queryKey: ['inventory-fleet'] });

  const header = (
    <PageHeader
      spec={{ ...spec, primaryAction: undefined }}
      actions={
        page.data?.is_lead ? (
          <Button onClick={() => setAdding(true)}>
            <PackagePlus className="size-4" /> Add from sales stock
          </Button>
        ) : null
      }
    />
  );
  if (page.isPending)
    return (
      <PageShell>
        {header}
        <Skeleton className="h-28 rounded-xl" />
        <Skeleton className="h-96 rounded-xl" />
      </PageShell>
    );
  if (page.isError || !page.data)
    return (
      <PageShell>
        {header}
        <ErrorState
          title="The test-drive fleet could not be loaded"
          description="Try again in a moment."
          reference="GDM-INVENTORY-FLEET"
          onRetry={() => void page.refetch()}
        />
      </PageShell>
    );
  const data = page.data;
  const kpis = data.kpis;
  const viewCounts: Record<FleetView, number> = {
    ACTIVE: kpis.total,
    READY: kpis.ready,
    ATTENTION: kpis.attention,
    ON_DRIVE: kpis.on_drive,
    RETIRED: kpis.retired,
  };

  return (
    <PageShell>
      {header}
      <UnderlineTabs
        ariaLabel="Fleet views"
        value={query.view}
        onValueChange={(view) => change({ view })}
        tabs={fleetViews.map((view) => ({
          value: view,
          label: viewLabels[view],
          count: viewCounts[view],
        }))}
      />
      <KpiGrid
        metrics={[
          {
            label: 'Fleet cars',
            value: String(kpis.total),
            helper: 'Demo cars in service',
            icon: CarFront,
            tone: 'bg-blue-50 text-blue-600',
          },
          {
            label: 'Ready',
            value: String(kpis.ready),
            helper: 'Clean, papers in date',
            icon: CheckCircle2,
            tone: 'bg-emerald-50 text-emerald-600',
          },
          {
            label: 'On a drive now',
            value: String(kpis.on_drive),
            helper: `${kpis.drives_today} drives today`,
            icon: Route,
            tone: 'bg-cyan-50 text-cyan-600',
          },
          {
            label: 'Needs attention',
            value: String(kpis.attention),
            helper: 'Condition, papers or service',
            icon: TriangleAlert,
            tone: 'bg-amber-50 text-amber-600',
          },
          {
            label: 'Papers due',
            value: String(kpis.papers_due),
            helper: 'Insurance or PUC within 30 days',
            icon: FileWarning,
            tone: 'bg-rose-50 text-rose-600',
          },
          {
            label: 'Service due',
            value: String(kpis.service_due),
            helper: 'Within 14 days or 500 km',
            icon: Wrench,
            tone: 'bg-violet-50 text-violet-600',
          },
        ]}
      />

      <Card className="sales-consultant-list-card border-slate-200/90 shadow-none">
        <CardContent className="p-4">
          <div className="grid grid-cols-1 items-end gap-2.5 sm:grid-cols-[2fr_1fr]">
            <label className="grid min-w-0 gap-1 text-[10px] font-medium text-label">
              Search
              <div className="relative">
                <Search className="absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input
                  className="h-8 bg-white pl-8 text-[10px]"
                  placeholder="Registration, model or VIN"
                  value={searchText}
                  onChange={(event) => setSearchText(event.target.value)}
                />
              </div>
            </label>
            <label className="grid min-w-0 gap-1 text-[10px] font-medium text-label">
              Branch
              <Select
                value={query.branchId || 'all'}
                onValueChange={(value) => change({ branchId: value === 'all' ? '' : value })}
              >
                <SelectTrigger className="h-8 w-full" aria-label="Branch">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All my branches</SelectItem>
                  {(branches.data ?? []).map((branch) => (
                    <SelectItem key={branch.id} value={branch.id}>
                      {branch.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
          </div>
        </CardContent>
      </Card>
      <Card className="sales-consultant-list-card overflow-hidden border-slate-200/90 shadow-none">
        <CardContent className="p-0">
          {rows.length === 0 ? (
            <div className="m-4 rounded-md border border-dashed p-10 text-center text-sm text-muted-foreground">
              No fleet cars match these filters.
            </div>
          ) : (
            <div className={cn('overflow-x-auto', page.isFetching && 'opacity-70')}>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Car</TableHead>
                    <TableHead>Registration</TableHead>
                    <TableHead>Condition</TableHead>
                    <TableHead>Odometer</TableHead>
                    <TableHead>Insurance</TableHead>
                    <TableHead>PUC</TableHead>
                    <TableHead>Next service</TableHead>
                    <TableHead>Drives</TableHead>
                    <TableHead className="w-24" />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.map((row) => (
                    <TableRow key={row.stock_unit_id}>
                      <TableCell>
                        <div className="flex items-center gap-3">
                          <CatalogThumbnail
                            src={resolveEntityImageUrl({
                              objectFileId: row.photo_object_file_id,
                              coverImageId: row.cover_image_id,
                              objectUrls,
                              coverUrls,
                              fallback: fallbackVehicleImage(row.vehicle),
                            })}
                            alt={row.vehicle}
                            size="sm"
                          />
                          <div className="min-w-0">
                            <div className="truncate font-medium text-heading">{row.vehicle}</div>
                            <div className="truncate text-xs text-muted-foreground">
                              {row.color ?? 'Colour not set'} · {row.branch_name}
                            </div>
                          </div>
                        </div>
                      </TableCell>
                      <TableCell>
                        {row.registration_number ? (
                          <span className="font-medium tabular-nums">
                            {row.registration_number}
                          </span>
                        ) : (
                          <span className="text-xs text-amber-700">Not recorded</span>
                        )}
                        <div className="text-xs text-muted-foreground">
                          Keys: {row.key_location ?? '—'}
                        </div>
                      </TableCell>
                      <TableCell>
                        <Badge variant={conditionVariant[row.condition]}>
                          {humanizeEnum(row.condition)}
                        </Badge>
                        {row.on_drive ? (
                          <div className="mt-1 text-xs text-cyan-700">On a drive now</div>
                        ) : null}
                        {row.retired_at ? (
                          <div className="mt-1 text-xs text-muted-foreground">
                            Retired {shortDate(row.retired_at)}
                          </div>
                        ) : null}
                      </TableCell>
                      <TableCell className="tabular-nums">
                        {row.odometer_km !== null
                          ? `${row.odometer_km.toLocaleString('en-IN')} km`
                          : '—'}
                        <div className="text-xs text-muted-foreground">
                          Fuel: {row.fuel_level ? humanizeEnum(row.fuel_level) : '—'}
                        </div>
                      </TableCell>
                      <TableCell className={cn(row.insurance_due && 'font-medium text-rose-700')}>
                        {shortDate(row.insurance_expiry)}
                        {row.insurance_due ? <div className="text-xs">Due soon</div> : null}
                      </TableCell>
                      <TableCell className={cn(row.puc_due && 'font-medium text-rose-700')}>
                        {shortDate(row.puc_expiry)}
                        {row.puc_due ? <div className="text-xs">Due soon</div> : null}
                      </TableCell>
                      <TableCell className={cn(row.service_due && 'font-medium text-amber-700')}>
                        {shortDate(row.next_service_date)}
                        {row.next_service_km ? (
                          <div className="text-xs text-muted-foreground">
                            or {row.next_service_km.toLocaleString('en-IN')} km
                          </div>
                        ) : null}
                      </TableCell>
                      <TableCell>
                        <span className="tabular-nums">{row.drives_30d}</span>
                        <span className="text-xs text-muted-foreground"> in 30 days</span>
                        <div className="text-xs text-muted-foreground">
                          Next: {row.next_drive_at ? shortDate(row.next_drive_at) : 'none'}
                        </div>
                      </TableCell>
                      <TableCell>
                        <div className="flex items-center justify-end gap-1">
                          {data.can_edit && !row.retired_at ? (
                            <Button size="sm" variant="outline" onClick={() => setEditing(row)}>
                              Update
                            </Button>
                          ) : null}
                          {data.is_lead && !row.retired_at ? (
                            <DropdownMenu>
                              <DropdownMenuTrigger asChild>
                                <Button size="icon" variant="ghost" aria-label="More actions">
                                  <MoreHorizontal className="size-4" />
                                </Button>
                              </DropdownMenuTrigger>
                              <DropdownMenuContent align="end">
                                <DropdownMenuItem onSelect={() => setRetiring(row)}>
                                  Retire from fleet
                                </DropdownMenuItem>
                              </DropdownMenuContent>
                            </DropdownMenu>
                          ) : null}
                        </div>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
          <TablePagination
            page={effective.page}
            pageSize={effective.pageSize}
            total={data.total}
            hasNextPage={effective.page * effective.pageSize < data.total}
            onPageChange={(next) => setQuery({ ...effective, page: next })}
            onPageSizeChange={(size) =>
              setQuery({ ...effective, page: 1, pageSize: size as FleetQuery['pageSize'] })
            }
          />
        </CardContent>
      </Card>

      {editing ? (
        <FleetEditSheet
          row={editing}
          onClose={() => setEditing(null)}
          onDone={() => {
            setEditing(null);
            refresh();
          }}
        />
      ) : null}
      {retiring ? (
        <RetireDialog
          row={retiring}
          onClose={() => setRetiring(null)}
          onDone={() => {
            setRetiring(null);
            refresh();
          }}
        />
      ) : null}
      {adding ? (
        <AddToFleetDialog
          scope={scope}
          onClose={() => setAdding(false)}
          onDone={() => {
            setAdding(false);
            refresh();
          }}
        />
      ) : null}
    </PageShell>
  );
}

function FleetEditSheet({
  row,
  onClose,
  onDone,
}: {
  row: FleetRow;
  onClose: () => void;
  onDone: () => void;
}) {
  const [form, setForm] = useState({
    registration_number: row.registration_number ?? '',
    registration_date: row.registration_date ?? '',
    insurance_policy_number: row.insurance_policy_number ?? '',
    insurance_expiry: row.insurance_expiry ?? '',
    puc_expiry: row.puc_expiry ?? '',
    odometer_km: row.odometer_km !== null ? String(row.odometer_km) : '',
    fuel_level: row.fuel_level ?? '',
    condition: row.condition as string,
    last_service_at: row.last_service_at ?? '',
    next_service_date: row.next_service_date ?? '',
    next_service_km: row.next_service_km !== null ? String(row.next_service_km) : '',
    key_location: row.key_location ?? '',
    notes: row.notes ?? '',
  });
  const set = (key: keyof typeof form) => (value: string) =>
    setForm((current) => ({ ...current, [key]: value }));
  const mutation = useMutation({
    mutationFn: () => {
      const fields: FleetFields = {
        registration_number: form.registration_number,
        registration_date: form.registration_date,
        insurance_policy_number: form.insurance_policy_number,
        insurance_expiry: form.insurance_expiry,
        puc_expiry: form.puc_expiry,
        fuel_level: form.fuel_level,
        condition: form.condition,
        last_service_at: form.last_service_at,
        next_service_date: form.next_service_date,
        next_service_km: form.next_service_km ? Number(form.next_service_km) : null,
        key_location: form.key_location,
        notes: form.notes,
      };
      if (form.odometer_km) fields.odometer_km = Number(form.odometer_km);
      return updateFleetVehicle(row.stock_unit_id, row.version, fields);
    },
    onSuccess: () => {
      toast.add({ type: 'success', title: 'Fleet car updated', description: row.vehicle });
      onDone();
    },
  });
  const dateField = (label: string, key: keyof typeof form) => (
    <FormDialogField label={label} optional>
      <DatePickerInput value={form[key]} onChange={set(key)} aria-label={label} />
    </FormDialogField>
  );
  return (
    <Sheet open onOpenChange={(open) => !open && onClose()}>
      <SheetContent className="flex w-full flex-col gap-0 p-0 sm:max-w-lg">
        <SheetHeader className="border-b p-4">
          <SheetTitle>{row.vehicle}</SheetTitle>
          <SheetDescription>
            VIN {row.vin} · {row.branch_name}
          </SheetDescription>
        </SheetHeader>
        <div className="flex-1 space-y-4 overflow-y-auto p-4">
          <FormDialogSection title="Registration" columns={2}>
            <FormDialogField label="Registration number" hint="e.g. KA 01 TD 1234">
              <Input
                value={form.registration_number}
                onChange={(event) => set('registration_number')(event.target.value)}
              />
            </FormDialogField>
            {dateField('Registration date', 'registration_date')}
          </FormDialogSection>
          <FormDialogSection title="Insurance and PUC" columns={2}>
            <FormDialogField label="Insurance policy no." optional>
              <Input
                value={form.insurance_policy_number}
                onChange={(event) => set('insurance_policy_number')(event.target.value)}
              />
            </FormDialogField>
            {dateField('Insurance expiry', 'insurance_expiry')}
            {dateField('PUC expiry', 'puc_expiry')}
          </FormDialogSection>
          <FormDialogSection title="Condition" columns={2}>
            <FormDialogField label="Condition" required>
              <Select value={form.condition} onValueChange={set('condition')}>
                <SelectTrigger aria-label="Condition">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {fleetConditions.map((condition) => (
                    <SelectItem key={condition} value={condition}>
                      {humanizeEnum(condition)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </FormDialogField>
            <FormDialogField label="Fuel level" optional>
              <Select
                value={form.fuel_level || 'none'}
                onValueChange={(value) => set('fuel_level')(value === 'none' ? '' : value)}
              >
                <SelectTrigger aria-label="Fuel level">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="none">Not recorded</SelectItem>
                  {fleetFuelLevels.map((level) => (
                    <SelectItem key={level} value={level}>
                      {humanizeEnum(level)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </FormDialogField>
            <FormDialogField label="Odometer (km)" optional hint="Cannot go below the last reading">
              <Input
                inputMode="numeric"
                value={form.odometer_km}
                onChange={(event) => set('odometer_km')(event.target.value.replace(/\D/g, ''))}
              />
            </FormDialogField>
            <FormDialogField label="Key location" optional>
              <Input
                value={form.key_location}
                onChange={(event) => set('key_location')(event.target.value)}
                placeholder="e.g. Key box 3"
              />
            </FormDialogField>
          </FormDialogSection>
          <FormDialogSection title="Service" columns={2}>
            {dateField('Last service', 'last_service_at')}
            {dateField('Next service date', 'next_service_date')}
            <FormDialogField label="Next service at (km)" optional>
              <Input
                inputMode="numeric"
                value={form.next_service_km}
                onChange={(event) => set('next_service_km')(event.target.value.replace(/\D/g, ''))}
              />
            </FormDialogField>
          </FormDialogSection>
          <FormDialogSection title="Notes">
            <FormDialogField label="Notes" optional>
              <Textarea
                value={form.notes}
                maxLength={1000}
                onChange={(event) => set('notes')(event.target.value)}
              />
            </FormDialogField>
          </FormDialogSection>
          {mutation.error ? (
            <p className="text-sm text-destructive">{fleetErrorText(mutation.error)}</p>
          ) : null}
        </div>
        <SheetFooter className="flex-row justify-end gap-2 border-t bg-slate-50/60 p-4">
          <Button variant="outline" onClick={onClose} disabled={mutation.isPending}>
            Cancel
          </Button>
          <Button onClick={() => mutation.mutate()} disabled={mutation.isPending}>
            {mutation.isPending ? 'Saving…' : 'Save'}
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}

function RetireDialog({
  row,
  onClose,
  onDone,
}: {
  row: FleetRow;
  onClose: () => void;
  onDone: () => void;
}) {
  const client = useQueryClient();
  const [reason, setReason] = useState('');
  const [backToSales, setBackToSales] = useState(false);
  const [moving, setMoving] = useState<string | null>(null);
  const drivesKey = ['inventory-fleet-car-drives', row.stock_unit_id];
  const drives = useQuery({
    queryKey: drivesKey,
    queryFn: ({ signal }) => fetchFleetCarDrives(row.stock_unit_id, signal),
  });
  const booked = drives.data ?? [];
  const onRoad = booked.filter((drive) => drive.status === 'ACTIVE');
  const scheduled = booked.filter((drive) => drive.status === 'SCHEDULED');
  const releaseReason = reason.trim().length >= 5 ? reason : 'Car leaving the test-drive fleet';
  const refreshDrives = () => void client.invalidateQueries({ queryKey: drivesKey });
  const sendBack = useMutation({
    mutationFn: (driveId: string) =>
      releaseFleetCarDrives(row.stock_unit_id, releaseReason, [driveId]),
    onSuccess: () => {
      toast.add({
        type: 'success',
        title: 'Drive sent back to wait for a car',
        description: 'It is in Stock Allocation → Test-drive cars.',
      });
      refreshDrives();
    },
  });
  const mutation = useMutation({
    mutationFn: async () => {
      if (scheduled.length > 0) await releaseFleetCarDrives(row.stock_unit_id, reason, null);
      return retireFleetVehicle(row.stock_unit_id, row.version, reason, backToSales);
    },
    onSuccess: () => {
      toast.add({
        type: 'success',
        title: 'Car retired from the fleet',
        description:
          scheduled.length > 0
            ? `${row.vehicle}. ${scheduled.length} drive(s) are waiting for another car.`
            : row.vehicle,
      });
      onDone();
    },
    onError: refreshDrives,
  });
  const error = mutation.error ?? sendBack.error;
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title="Retire from the fleet"
      description={`${row.vehicle} · ${row.registration_number ?? row.vin}`}
      submitLabel={
        scheduled.length > 0 ? `Hand back ${scheduled.length} drive(s) and retire` : 'Retire car'
      }
      pendingLabel="Retiring…"
      destructive
      pending={mutation.isPending}
      submitDisabled={reason.trim().length < 5 || onRoad.length > 0 || drives.isPending}
      error={error ? fleetErrorText(error) : undefined}
      onSubmit={(event) => {
        event.preventDefault();
        mutation.mutate();
      }}
    >
      {booked.length > 0 ? (
        <ErrorWithFix
          title={
            onRoad.length > 0
              ? 'This car is on a test drive right now. Retire it after the drive ends.'
              : `This car has ${booked.length} test drive(s) booked. Move them to another car, or send them back to wait — or retire anyway and they all wait for a new car.`
          }
        >
          <ul className="divide-y divide-amber-100 rounded-lg border border-amber-100 bg-white">
            {booked.map((drive) => (
              <li key={drive.id} className="space-y-2 p-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0">
                    <p className="truncate font-medium text-heading">
                      {drive.customer_name ?? 'Customer'}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {new Date(drive.scheduled_at).toLocaleString('en-IN', {
                        day: '2-digit',
                        month: 'short',
                        hour: '2-digit',
                        minute: '2-digit',
                      })}
                      {drive.consultant_name ? ` · ${drive.consultant_name}` : ''}
                    </p>
                  </div>
                  {drive.status === 'ACTIVE' ? (
                    <Badge variant="warning">On the road</Badge>
                  ) : (
                    <div className="flex gap-1.5">
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={() => setMoving(moving === drive.id ? null : drive.id)}
                      >
                        Move to another car
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={sendBack.isPending}
                        onClick={() => sendBack.mutate(drive.id)}
                      >
                        Send back to wait
                      </Button>
                    </div>
                  )}
                </div>
                {moving === drive.id ? (
                  <MoveDriveToCar
                    stockUnitId={row.stock_unit_id}
                    driveId={drive.id}
                    reason={releaseReason}
                    onMoved={() => {
                      setMoving(null);
                      refreshDrives();
                    }}
                  />
                ) : null}
              </li>
            ))}
          </ul>
        </ErrorWithFix>
      ) : null}
      <FormDialogSection title="Why it leaves" columns={1}>
        <FormDialogField label="Reason" required hint="At least 5 characters">
          <Textarea
            rows={3}
            value={reason}
            placeholder="e.g. 18,000 km done, selling it as a demo car"
            onChange={(event) => setReason(event.target.value)}
          />
        </FormDialogField>
        <FormDialogCheckbox
          checked={backToSales}
          onCheckedChange={setBackToSales}
          label="Return it to sales stock"
          description="It becomes a sales car again and can be sold as a demo car."
        />
      </FormDialogSection>
    </FormDialog>
  );
}

/** Hands one drive back and puts it straight on another ready fleet car. */
function MoveDriveToCar({
  stockUnitId,
  driveId,
  reason,
  onMoved,
}: {
  stockUnitId: string;
  driveId: string;
  reason: string;
  onMoved: () => void;
}) {
  const [target, setTarget] = useState<{ requestId: string; version: number } | null>(null);
  const release = useMutation({
    mutationFn: () => releaseFleetCarDrives(stockUnitId, reason, [driveId]),
    onSuccess: (result) => {
      const released = result.released[0];
      if (released)
        setTarget({ requestId: released.request_id, version: released.request_version });
    },
  });
  const candidates = useQuery({
    queryKey: ['inventory-fleet-move-candidates', target?.requestId],
    queryFn: ({ signal }) => fetchFleetCandidates(target?.requestId ?? '', signal),
    enabled: Boolean(target),
  });
  const assign = useMutation({
    mutationFn: (unitId: string) =>
      assignFleetCar(target?.requestId ?? '', target?.version ?? 1, unitId),
    onSuccess: (result) => {
      toast.add({ type: 'success', title: `Drive moved to ${result.registration_number}` });
      onMoved();
    },
  });
  const ready = (candidates.data?.candidates ?? []).filter(
    (candidate) => candidate.ready && candidate.stock_unit_id !== stockUnitId,
  );
  if (!target)
    return (
      <div className="flex items-center justify-between gap-2 rounded-md bg-slate-50 p-2 text-xs">
        <span className="text-muted-foreground">
          The drive leaves this car first, then you pick its new car.
        </span>
        <Button
          type="button"
          size="sm"
          disabled={release.isPending}
          onClick={() => release.mutate()}
        >
          {release.isPending ? 'Freeing…' : 'Free it and pick a car'}
        </Button>
      </div>
    );
  return (
    <div className="space-y-1.5 rounded-md bg-slate-50 p-2 text-xs">
      {candidates.isPending ? (
        <p className="text-muted-foreground">Finding ready cars…</p>
      ) : ready.length === 0 ? (
        <p className="text-muted-foreground">
          No other fleet car is ready at that time. The drive now waits in Stock Allocation →
          Test-drive cars.
        </p>
      ) : (
        ready.slice(0, 5).map((candidate) => (
          <div key={candidate.stock_unit_id} className="flex items-center justify-between gap-2">
            <span>
              <span className="font-medium text-heading">{candidate.vehicle}</span> ·{' '}
              {candidate.registration_number ?? '—'}
              {candidate.same_model ? ' · same model' : ''}
            </span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={assign.isPending}
              onClick={() => assign.mutate(candidate.stock_unit_id)}
            >
              Use this car
            </Button>
          </div>
        ))
      )}
      {assign.error ? <p className="text-destructive">{fleetErrorText(assign.error)}</p> : null}
    </div>
  );
}

function AddToFleetDialog({
  scope,
  onClose,
  onDone,
}: {
  scope: readonly unknown[];
  onClose: () => void;
  onDone: () => void;
}) {
  const [searchText, setSearchText] = useState('');
  const search = useDebouncedValue(searchText, 300);
  const [unitId, setUnitId] = useState('');
  const [registration, setRegistration] = useState('');
  const [reason, setReason] = useState('');
  const units = useQuery({
    queryKey: ['inventory-fleet-add-candidates', ...scope, search],
    queryFn: ({ signal }) =>
      fetchStockUnitPage(
        { ...parseInventoryQuery(new URLSearchParams(), 'units'), filter: 'available', search },
        signal,
      ),
    placeholderData: keepPreviousData,
  });
  const mutation = useMutation({
    mutationFn: () => moveStockUnitToFleet(unitId, registration, reason),
    onSuccess: () => {
      toast.add({ type: 'success', title: 'Car added to the test-drive fleet' });
      onDone();
    },
  });
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title="Add a car to the test-drive fleet"
      description="A free sales car becomes a demo car. It leaves sales stock and cannot be allocated to a booking."
      submitLabel="Add to fleet"
      pendingLabel="Adding…"
      pending={mutation.isPending}
      submitDisabled={!unitId || reason.trim().length < 5}
      error={mutation.error ? fleetErrorText(mutation.error) : undefined}
      onSubmit={(event) => {
        event.preventDefault();
        mutation.mutate();
      }}
    >
      <FormDialogSection title="Car">
        <FormDialogField label="Find an available car" hint="Search VIN, model or colour">
          <Input value={searchText} onChange={(event) => setSearchText(event.target.value)} />
        </FormDialogField>
        <div className="max-h-56 space-y-1 overflow-y-auto rounded-md border bg-white p-1">
          {(units.data?.records ?? []).map((unit) => (
            <button
              key={unit.id}
              type="button"
              onClick={() => setUnitId(unit.id)}
              className={cn(
                'flex w-full items-center justify-between gap-2 rounded px-2 py-1.5 text-left text-sm hover:bg-slate-50',
                unitId === unit.id && 'bg-blue-50 ring-1 ring-blue-200',
              )}
            >
              <span className="min-w-0">
                <span className="block truncate font-medium">
                  {unit.model_name} {unit.variant_name}
                </span>
                <span className="block truncate text-xs text-muted-foreground">
                  {unit.vin} · {unit.color ?? '—'} · {unit.branch_name}
                </span>
              </span>
              <span className="shrink-0 text-xs text-muted-foreground">
                {unit.days_in_stock}d in stock
              </span>
            </button>
          ))}
          {units.data && units.data.records.length === 0 ? (
            <p className="p-3 text-sm text-muted-foreground">No free sales car matches.</p>
          ) : null}
        </div>
      </FormDialogSection>
      <FormDialogSection title="Details" columns={2}>
        <FormDialogField label="Registration number" optional hint="Can be added later">
          <Input value={registration} onChange={(event) => setRegistration(event.target.value)} />
        </FormDialogField>
        <FormDialogField label="Reason" required hint="At least 5 characters">
          <Input
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            placeholder="e.g. New demo car for Elevate launch"
          />
        </FormDialogField>
      </FormDialogSection>
      <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <CalendarClock className="size-3.5" /> Record insurance and PUC dates after adding, so
        expiry alerts work.
      </p>
    </FormDialog>
  );
}
