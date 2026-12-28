'use client';
import { TablePagination } from '@/components/shared/table-pagination';
import { VehicleSpecificationsEditor } from './vehicle-specifications-editor';
import { vehicleSpecificationsSchema } from './vehicle-specifications';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  CarFront,
  Database,
  LayoutGrid,
  List,
  Pencil,
  Plus,
  Search,
  ToggleLeft,
  X,
} from 'lucide-react';
import { useState } from 'react';
import { getCoreRowModel, useReactTable, type ColumnDef } from '@tanstack/react-table';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { KpiGrid } from '@/components/shared/kpi-grid';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { ErrorState } from '@/components/shared/page-states';
import { CustomerImportButton } from '@/features/imports/customer-import-card';
import { MasterDataSkeleton } from '@/components/skeletons';
import { StatusBadge } from '@/components/shared/status-badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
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
import { SearchSelect } from '@/components/ui/search-select';
import { useDebouncedValue } from '@/hooks/use-debounced-value';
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
import type { Metric, PageSpec } from '@/lib/domain';
import {
  fetchMasterDataWorkspace,
  setMasterDataActive,
  saveVehicleMaster,
  setVariantPricing,
  type MasterDataCategory,
  type MasterDataRecord,
} from './master-data-workspace-api';
import { fetchMasterDataRequests } from '@/features/master-data-requests/master-data-requests-api';
import { CrmListsPanel } from '@/features/crm-lists/crm-lists-panel';
import { MasterDataRequestsPanel } from '@/features/master-data-requests/master-data-requests-panel';
import { CatalogThumbnail } from '@/components/shared/catalog-thumbnail';
import { ModelCards, useModelPhotos } from './model-photo';
import { UnderlineTabs } from '@/components/shared/underline-tabs';

const categories: Array<{ value: MasterDataCategory; label: string }> = [
  { value: 'MODELS', label: 'Models' },
  { value: 'VARIANTS', label: 'Variants' },
  { value: 'COLOURS', label: 'Colours' },
  { value: 'BRANDS', label: 'Brands' },
];

/**
 * An empty price box means "no list price for this variant", not zero. Sending
 * 0 would make the quotation form prefill a free car, so anything that is not a
 * usable non-negative number is stored as null and simply does not prefill.
 */
const asPriceOrNull = (value: string) => {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
};

export function MasterDataWorkspace({
  spec,
  allowImport = false,
}: {
  spec: PageSpec;
  allowImport?: boolean;
}) {
  const session = useWorkspaceSession();
  const [category, setCategory] = useState<MasterDataCategory>('MODELS');
  const [section, setSection] = useState<'catalogue' | 'requests' | 'lists'>(() => {
    const view =
      typeof window === 'undefined' ? '' : new URLSearchParams(window.location.search).get('view');
    return view === 'requests' || view === 'lists' ? view : 'catalogue';
  });
  const pendingRequests = useQuery({
    queryKey: ['master-data-requests', 'PENDING', 1, 25],
    queryFn: ({ signal }) =>
      fetchMasterDataRequests({ status: 'PENDING', page: 1, pageSize: 25 }, signal),
    staleTime: 60_000,
  });
  const [view, setView] = useState<'cards' | 'list'>('cards');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [isAddOpen, setIsAddOpen] = useState(false);
  const [editing, setEditing] = useState<MasterDataRecord | null>(null);
  const [parentSearch, setParentSearch] = useState('');
  const [pageSize, setPageSize] = useState<25 | 50 | 100>(25);
  const debouncedSearch = useDebouncedValue(search, 300);
  const debouncedParentSearch = useDebouncedValue(parentSearch, 300);
  const [specifications, setSpecifications] = useState<Record<string, unknown>>({});

  // Form State for Model / Variant creation
  const [nameInput, setNameInput] = useState('');
  const [selectedParentId, setSelectedParentId] = useState('');
  const [fuelType, setFuelType] = useState('PETROL');
  const [transmission, setTransmission] = useState('MANUAL');
  // Held as strings so an empty box stays empty rather than saving a zero price.
  const [exShowroomPrice, setExShowroomPrice] = useState('');
  const [insuranceAmount, setInsuranceAmount] = useState('');
  const [registrationAmount, setRegistrationAmount] = useState('');

  const client = useQueryClient();
  const data = useQuery({
    queryKey: [
      'master-data',
      ...workspaceQueryScope(session),
      category,
      page,
      pageSize,
      debouncedSearch,
    ],
    queryFn: ({ signal }) =>
      fetchMasterDataWorkspace(category, page, debouncedSearch, signal, pageSize),
    placeholderData: keepPreviousData,
    staleTime: 60_000,
  });

  // Query brands when creating a model
  const brandsQuery = useQuery({
    queryKey: [
      'master-data',
      ...workspaceQueryScope(session),
      'brand-options',
      debouncedParentSearch,
    ],
    queryFn: ({ signal }) => fetchMasterDataWorkspace('BRANDS', 1, debouncedParentSearch, signal),
    enabled: isAddOpen && category === 'MODELS',
    staleTime: 60_000,
  });

  // Query models when creating a variant
  const modelsQuery = useQuery({
    queryKey: [
      'master-data',
      ...workspaceQueryScope(session),
      'model-options',
      debouncedParentSearch,
    ],
    queryFn: ({ signal }) => fetchMasterDataWorkspace('MODELS', 1, debouncedParentSearch, signal),
    enabled: isAddOpen && category === 'VARIANTS',
    staleTime: 60_000,
  });

  const toggle = useMutation({
    meta: { toast: false },
    mutationFn: ({ id, active }: { id: string; active: boolean }) =>
      setMasterDataActive(category, id, active),
    onSuccess: () => {
      toast.add({
        type: 'success',
        title: 'Master data updated',
        description: 'The status change is recorded in the audit log.',
      });
      client.invalidateQueries({ queryKey: ['master-data'] });
      client.invalidateQueries({ queryKey: ['vehicle-colour-options'] });
      client.invalidateQueries({ queryKey: ['inventory-variant-options'] });
    },
    onError: () =>
      toast.add({
        type: 'error',
        title: 'Update failed',
        description: 'Check your administrator access and retry.',
      }),
  });

  const createMutation = useMutation({
    meta: { toast: false },
    mutationFn: async () => {
      if (category === 'LEAD_SOURCES') throw new Error('Select a vehicle category.');
      if (category === 'VARIANTS') vehicleSpecificationsSchema.parse(specifications);
      const saved = await saveVehicleMaster({
        category,
        id: editing?.id,
        parentId: selectedParentId,
        name: nameInput,
        active: editing?.active ?? true,
        specifications:
          category === 'VARIANTS' ? { ...specifications, fuel_type: fuelType, transmission } : {},
      });
      // Pricing is a second call because it is variant-only, while
      // save_vehicle_master is the shared boundary for every category. It needs
      // the id back, so it can only run once the row above exists.
      if (category === 'VARIANTS') {
        await setVariantPricing({
          variantId: saved.id,
          exShowroomPrice: asPriceOrNull(exShowroomPrice),
          insuranceAmount: asPriceOrNull(insuranceAmount),
          registrationAmount: asPriceOrNull(registrationAmount),
        });
      }
      return saved;
    },
    onSuccess: () => {
      toast.add({
        type: 'success',
        title: 'Vehicle master saved',
        description: `${nameInput} has been ${editing ? 'updated' : 'added'}.`,
      });
      setIsAddOpen(false);
      setNameInput('');
      setSelectedParentId('');
      setExShowroomPrice('');
      setInsuranceAmount('');
      setRegistrationAmount('');
      client.invalidateQueries({ queryKey: ['master-data'] });
      client.invalidateQueries({ queryKey: ['vehicle-colour-options'] });
      client.invalidateQueries({ queryKey: ['inventory-variant-options'] });
    },
    onError: (err: unknown) => {
      toast.add({
        type: 'error',
        title: 'Save failed',
        description: err instanceof Error ? err.message : 'Please check your input values.',
      });
    },
  });

  const openEditor = (row: MasterDataRecord | null) => {
    setEditing(row);
    setNameInput(row?.name ?? '');
    setSelectedParentId(row?.brand_id ?? row?.model_id ?? '');
    setParentSearch('');
    setSpecifications(row?.specifications ?? {});
    setFuelType(String(row?.specifications?.fuel_type ?? 'PETROL'));
    setTransmission(String(row?.specifications?.transmission ?? 'MANUAL'));
    setExShowroomPrice(row?.ex_showroom_price != null ? String(row.ex_showroom_price) : '');
    setInsuranceAmount(row?.insurance_amount != null ? String(row.insurance_amount) : '');
    setRegistrationAmount(row?.registration_amount != null ? String(row.registration_amount) : '');
    setIsAddOpen(true);
  };
  const parentQuery = category === 'MODELS' ? brandsQuery : modelsQuery;
  const parentOptions = (parentQuery.data?.records ?? []).map((row) => ({
    value: row.id,
    label: row.name,
    description: row.brand_name,
  }));
  const existingParentId = editing?.brand_id ?? editing?.model_id;
  if (existingParentId && !parentOptions.some((row) => row.value === existingParentId)) {
    parentOptions.unshift({
      value: existingParentId,
      label:
        editing?.brand_name && category === 'MODELS'
          ? editing.brand_name
          : (editing?.model_name ?? 'Current selection'),
      description: undefined,
    });
  }
  const needsParent = category === 'MODELS' || category === 'VARIANTS';
  const categoryLabel =
    category === 'MODELS'
      ? 'Model'
      : category === 'VARIANTS'
        ? 'Variant'
        : category === 'COLOURS'
          ? 'Colour'
          : 'Brand';

  const columns: ColumnDef<MasterDataRecord>[] = [
    { accessorKey: 'name' },
    ...(category === 'MODELS' ? [{ accessorKey: 'brand_name' }] : []),
    ...(category === 'VARIANTS'
      ? [{ accessorKey: 'model_name' }, { accessorKey: 'brand_name' }]
      : []),
    ...(category === 'LEAD_SOURCES' ? [{ accessorKey: 'canonical_source' }] : []),
    { accessorKey: 'active' },
    { accessorKey: 'created_at' },
    { id: 'actions' },
  ];
  // eslint-disable-next-line react-hooks/incompatible-library
  const table = useReactTable({
    data: data.data?.records ?? [],
    columns,
    getCoreRowModel: getCoreRowModel(),
    manualPagination: true,
    rowCount: data.data?.total ?? 0,
    state: { pagination: { pageIndex: page - 1, pageSize } },
    getRowId: (row) => row.id,
  });

  const hasPhotos = category === 'MODELS' || category === 'VARIANTS';
  // While another category loads, the rows on screen are still the old ones.
  const showCards =
    category === 'MODELS' &&
    view === 'cards' &&
    !(data.isPlaceholderData && !data.data?.records[0]?.brand_id);
  const photoOf = useModelPhotos(hasPhotos && !showCards ? (data.data?.records ?? []) : []);

  if (data.isPending) return <MasterDataSkeleton />;
  if (!data.data)
    return (
      <PageShell>
        <PageHeader spec={{ ...spec, primaryAction: undefined }} />
        <ErrorState
          title="CRM configuration is unavailable"
          description="Confirm your administrator permission and retry."
          onRetry={() => void data.refetch()}
          retrying={data.isFetching}
        />
      </PageShell>
    );
  const k = data.data.kpis;
  const metrics: Metric[] = [
    {
      label: 'Brands',
      value: String(k.brands),
      icon: CarFront,
      tone: 'bg-blue-50 text-blue-700',
    },
    {
      label: 'Models',
      value: String(k.models),
      icon: CarFront,
      tone: 'bg-indigo-50 text-indigo-700',
    },
    {
      label: 'Variants',
      value: String(k.variants),
      icon: Database,
      tone: 'bg-violet-50 text-violet-700',
    },
  ];

  return (
    <PageShell>
      <PageHeader
        spec={{ ...spec, primaryAction: undefined }}
        actions={allowImport ? <CustomerImportButton /> : undefined}
      />
      <UnderlineTabs
        ariaLabel="Master data sections"
        value={section}
        onValueChange={setSection}
        tabs={[
          { value: 'catalogue', label: 'Catalogue' },
          { value: 'requests', label: 'Requests', count: pendingRequests.data?.counts.PENDING },
          { value: 'lists', label: 'Reasons & sources' },
        ]}
      />
      {section === 'requests' ? <MasterDataRequestsPanel /> : null}
      {section === 'lists' ? <CrmListsPanel /> : null}
      <div className={section !== 'catalogue' ? 'hidden' : 'space-y-5'}>
        <KpiGrid metrics={metrics} />
        <div className="grid gap-5 xl:grid-cols-[210px_minmax(0,1fr)]">
          <Card className="shadow-none">
            <CardHeader>
              <CardTitle className="text-base">Master categories</CardTitle>
            </CardHeader>
            <CardContent className="space-y-1">
              {categories.map((item) => (
                <Button
                  key={item.value}
                  className="w-full justify-start"
                  variant={category === item.value ? 'secondary' : 'ghost'}
                  onClick={() => {
                    setCategory(item.value);
                    setPage(1);
                  }}
                >
                  {item.label}
                </Button>
              ))}
            </CardContent>
          </Card>
          <Card className="shadow-none">
            <CardHeader className="border-b">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="relative min-w-0 flex-1">
                  <Search className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
                  <Input
                    className="pl-9 pr-8"
                    value={search}
                    onChange={(event) => {
                      setSearch(event.target.value);
                      setPage(1);
                    }}
                    placeholder={`Search ${category.toLowerCase().replaceAll('_', ' ')}`}
                  />
                  {search ? (
                    <button
                      type="button"
                      aria-label="Clear search"
                      onClick={() => {
                        setSearch('');
                        setPage(1);
                      }}
                      className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
                    >
                      <X className="size-3.5" />
                    </button>
                  ) : null}
                </div>
                <div className="flex items-center gap-2">
                  {category === 'MODELS' ? (
                    <div className="flex rounded-md border p-0.5" role="group" aria-label="View">
                      {(
                        [
                          ['cards', 'Pictures', LayoutGrid],
                          ['list', 'List', List],
                        ] as const
                      ).map(([value, label, Icon]) => (
                        <Button
                          key={value}
                          size="icon"
                          variant={view === value ? 'secondary' : 'ghost'}
                          className="size-8"
                          title={label}
                          aria-label={label}
                          aria-pressed={view === value}
                          onClick={() => setView(value)}
                        >
                          <Icon className="size-4" />
                        </Button>
                      ))}
                    </div>
                  ) : null}
                  {category !== 'LEAD_SOURCES' && (
                    <Button size="sm" className="gap-1.5" onClick={() => openEditor(null)}>
                      <Plus className="size-4" /> Add {categoryLabel}
                    </Button>
                  )}
                </div>
              </div>
            </CardHeader>
            <CardContent className="overflow-x-auto p-0">
              {showCards ? (
                <ModelCards
                  rows={data.data.records}
                  busy={toggle.isPending || data.isPlaceholderData}
                  onEdit={openEditor}
                  onToggle={(row) => toggle.mutate({ id: row.id, active: !row.active })}
                />
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Name</TableHead>
                      {category === 'MODELS' && <TableHead>Brand</TableHead>}
                      {category === 'VARIANTS' && (
                        <>
                          <TableHead>Model</TableHead>
                          <TableHead>Brand</TableHead>
                        </>
                      )}
                      {category === 'LEAD_SOURCES' && <TableHead>Canonical source</TableHead>}
                      <TableHead>Status</TableHead>
                      <TableHead>Created</TableHead>
                      <TableHead className="text-right">Action</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {data.data.records.length ? (
                      table.getRowModel().rows.map(({ original: row }) => (
                        <TableRow key={row.id} className="hover:bg-slate-50/80">
                          <TableCell className="font-medium">
                            {hasPhotos ? (
                              <span className="flex items-center gap-3">
                                <RowPhoto photo={photoOf(row)} name={row.name} />
                                {row.name}
                              </span>
                            ) : (
                              row.name
                            )}
                          </TableCell>
                          {category === 'MODELS' && <TableCell>{row.brand_name}</TableCell>}
                          {category === 'VARIANTS' && (
                            <>
                              <TableCell className="font-medium text-primary">
                                {row.model_name ?? '—'}
                              </TableCell>
                              <TableCell className="text-muted-foreground">
                                {row.brand_name ?? '—'}
                              </TableCell>
                            </>
                          )}
                          {category === 'LEAD_SOURCES' && (
                            <TableCell>{row.canonical_source}</TableCell>
                          )}
                          <TableCell>
                            <StatusBadge value={row.active ? 'Active' : 'Inactive'} />
                          </TableCell>
                          <TableCell>
                            {new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium' }).format(
                              new Date(row.created_at),
                            )}
                          </TableCell>
                          <TableCell className="text-right">
                            {category !== 'LEAD_SOURCES' && (
                              <Button
                                size="sm"
                                variant="ghost"
                                disabled={toggle.isPending || data.isPlaceholderData}
                                onClick={() => openEditor(row)}
                              >
                                <Pencil className="mr-1 size-3.5" /> Edit
                              </Button>
                            )}
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={toggle.isPending || data.isPlaceholderData}
                              onClick={() => toggle.mutate({ id: row.id, active: !row.active })}
                            >
                              <ToggleLeft className="size-3.5 mr-1" />{' '}
                              {row.active ? 'Deactivate' : 'Activate'}
                            </Button>
                          </TableCell>
                        </TableRow>
                      ))
                    ) : (
                      <TableRow>
                        <TableCell
                          colSpan={columns.length}
                          className="h-24 text-center text-muted-foreground"
                        >
                          No records found.
                        </TableCell>
                      </TableRow>
                    )}
                  </TableBody>
                </Table>
              )}
            </CardContent>
            <TablePagination
              page={page}
              pageSize={pageSize}
              total={data.data.total}
              onPageChange={setPage}
              onPageSizeChange={(size) => {
                setPageSize(size);
                setPage(1);
              }}
            />
          </Card>
        </div>

        {/* Add Model / Variant Dialog */}
        <Dialog
          open={isAddOpen}
          onOpenChange={(open) => {
            if (!createMutation.isPending) setIsAddOpen(open);
          }}
        >
          <DialogContent>
            <DialogHeader>
              <DialogTitle>
                {editing ? 'Edit' : 'Add'} {categoryLabel}
              </DialogTitle>
              <DialogDescription>
                Manage the dealership vehicle catalog. Saved stock colours and sales document
                snapshots are preserved.
              </DialogDescription>
            </DialogHeader>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                createMutation.mutate();
              }}
              className="space-y-4 py-2"
            >
              {needsParent && (
                <div className="space-y-2">
                  <Label htmlFor="master-parent">
                    {category === 'MODELS' ? 'Brand' : 'Vehicle model'}
                  </Label>
                  <SearchSelect
                    key={`${category}-${editing?.id ?? 'new'}`}
                    id="master-parent"
                    value={selectedParentId}
                    onValueChange={setSelectedParentId}
                    options={parentOptions}
                    search={parentSearch}
                    onSearchChange={setParentSearch}
                    isPending={parentQuery.isPending}
                    isFetching={parentQuery.isFetching}
                    isError={parentQuery.isError}
                    placeholder={category === 'MODELS' ? 'Choose brand' : 'Choose model'}
                  />
                </div>
              )}

              <div className="space-y-2">
                <Label htmlFor="master-name">{categoryLabel} name</Label>
                <Input
                  id="master-name"
                  required
                  maxLength={80}
                  placeholder={category === 'COLOURS' ? 'e.g. Platinum White Pearl' : 'Name'}
                  value={nameInput}
                  onChange={(e) => setNameInput(e.target.value)}
                />
              </div>

              {category === 'VARIANTS' && (
                <div className="grid grid-cols-2 gap-4">
                  <div className="space-y-2">
                    <Label htmlFor="fuel-type">Fuel Type</Label>
                    <Select value={fuelType} onValueChange={setFuelType}>
                      <SelectTrigger id="fuel-type" className="[&>span]:truncate">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="PETROL">Petrol</SelectItem>
                        <SelectItem value="DIESEL">Diesel</SelectItem>
                        <SelectItem value="ELECTRIC">Electric (EV)</SelectItem>
                        <SelectItem value="HYBRID">Strong Hybrid</SelectItem>
                        <SelectItem value="CNG">CNG</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="trans-type">Transmission</Label>
                    <Select value={transmission} onValueChange={setTransmission}>
                      <SelectTrigger id="trans-type" className="[&>span]:truncate">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="MANUAL">Manual</SelectItem>
                        <SelectItem value="AUTOMATIC">Automatic (AT)</SelectItem>
                        <SelectItem value="CVT">CVT</SelectItem>
                        <SelectItem value="DCT">DCT / DSG</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                </div>
              )}

              {category === 'VARIANTS' && (
                <div className="space-y-2">
                  <p className="text-xs font-medium text-muted-foreground">
                    Price list — used to prefill new quotations. Ex-showroom price is also shown in
                    shared comparisons; insurance and registration stay private.
                  </p>
                  <div className="grid grid-cols-3 gap-4">
                    {(
                      [
                        ['Ex-showroom', exShowroomPrice, setExShowroomPrice],
                        ['Insurance', insuranceAmount, setInsuranceAmount],
                        ['Registration', registrationAmount, setRegistrationAmount],
                      ] as const
                    ).map(([label, value, set]) => (
                      <div key={label} className="space-y-2">
                        <Label htmlFor={`price-${label}`}>{label}</Label>
                        <Input
                          id={`price-${label}`}
                          inputMode="decimal"
                          placeholder="0"
                          value={value}
                          onChange={(event) => set(event.target.value)}
                        />
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {category === 'VARIANTS' && (
                <VehicleSpecificationsEditor value={specifications} onChange={setSpecifications} />
              )}

              <DialogFooter className="pt-3">
                <Button
                  type="button"
                  variant="outline"
                  disabled={createMutation.isPending}
                  onClick={() => setIsAddOpen(false)}
                >
                  Cancel
                </Button>
                <Button
                  type="submit"
                  disabled={
                    (needsParent && !selectedParentId) ||
                    !nameInput.trim() ||
                    createMutation.isPending
                  }
                >
                  {createMutation.isPending ? 'Saving…' : 'Save record'}
                </Button>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>
      </div>
    </PageShell>
  );
}

function RowPhoto({ photo, name }: { photo: { src: string | null }; name: string }) {
  return photo.src ? (
    <CatalogThumbnail src={photo.src} alt={name} />
  ) : (
    <span className="h-11 w-14 shrink-0 rounded-lg border bg-slate-50" />
  );
}
