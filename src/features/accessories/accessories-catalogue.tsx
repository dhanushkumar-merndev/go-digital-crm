'use client';

import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Boxes, IndianRupee, Layers, Package, Plus, Search, Trash2, X } from 'lucide-react';
import { usePathname, useSearchParams } from 'next/navigation';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import {
  FormDialog,
  FormDialogCheckbox,
  FormDialogField,
  FormDialogSection,
} from '@/components/shared/form-dialog';
import { KpiGrid, kpiGridColumns } from '@/components/shared/kpi-grid';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { ErrorState } from '@/components/shared/page-states';
import { TablePagination } from '@/components/shared/table-pagination';
import { UnderlineTabs } from '@/components/shared/underline-tabs';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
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
import { imageUploadMessage, uploadPrivateImage, useObjectImageUrls } from '@/lib/media-urls';
import { replaceQueryString } from '@/lib/navigation/replace-query-string';
import { retryRpcRead } from '@/lib/supabase/read-rpc';
import { cn } from '@/lib/utils';
import { fallbackAccessoryImage } from '@/lib/vehicle-image';
import { MasterDataRequestsPanel } from '@/features/master-data-requests/master-data-requests-panel';
import { addAccessoryCategory } from '@/features/inventory/accessories-api';
import {
  AccessoryCategorySelect,
  accessoryCategoriesQueryKey,
  useAccessoryCategories,
  useAccessoryCategoryLabel,
} from '@/features/inventory/accessory-category-select';
import {
  accessoriesErrorText,
  fetchAccessoryCatalogue,
  fetchAccessoryPacks,
  fetchAccessoryPicker,
  rupees,
  saveAccessoryItem,
  saveAccessoryPack,
  type AccessoryPack,
  type CatalogueRow,
} from './accessories-api';
import { useAccessoriesAction } from './accessories-shared';
import { AccessoryFreeDialog, AccessoryFreeSummary } from './accessory-free-dialog';

// Catalogue (owner plan 2026-12-17): every accessory with its MRP, our cost, HSN and the models it
// fits; packs per model that Sales picks on the quotation; categories; and requests for items
// people could not find. The Accessories Manager edits; the Executive reads.

const tabs = ['items', 'packs', 'categories', 'requests'] as const;
type Tab = (typeof tabs)[number];
const tabLabels: Record<Tab, string> = {
  items: 'Items',
  packs: 'Packs per model',
  categories: 'Categories',
  requests: 'Requests',
};

export function AccessoryCatalogue({ spec }: { spec: PageSpec }) {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const initial = searchParams.get('view') ?? '';
  const [tab, setTab] = useState<Tab>(
    (tabs as readonly string[]).includes(initial) ? (initial as Tab) : 'items',
  );
  return (
    <PageShell>
      <PageHeader spec={{ ...spec, primaryAction: undefined }} />
      <UnderlineTabs
        ariaLabel="Catalogue sections"
        value={tab}
        onValueChange={(value) => {
          setTab(value as Tab);
          replaceQueryString(pathname, `view=${value}`);
        }}
        tabs={tabs.map((value) => ({ value, label: tabLabels[value] }))}
      />
      {tab === 'items' ? <AccessoryCatalogueItems /> : null}
      {tab === 'packs' ? <PacksTab /> : null}
      {tab === 'categories' ? <CategoriesTab /> : null}
      {tab === 'requests' ? <MasterDataRequestsPanel /> : null}
    </PageShell>
  );
}

// ------------------------------------------------------------------ items
/** The catalogue list; read-only for everyone but the Accessories Manager (Inventory reads it too). */
export function AccessoryCatalogueItems() {
  const session = useWorkspaceSession();
  const scope = workspaceQueryScope(session);
  const categoryLabel = useAccessoryCategoryLabel();
  const categories = useAccessoryCategories();
  const [category, setCategory] = useState('');
  const [modelId, setModelId] = useState('');
  const [searchText, setSearchText] = useState('');
  const search = useDebouncedValue(searchText, 300);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<25 | 50 | 100>(25);
  const [editing, setEditing] = useState<CatalogueRow | 'new' | null>(null);
  const [freeFor, setFreeFor] = useState<CatalogueRow | null>(null);
  const query = { category, modelId, search, page, pageSize };
  const catalogue = useQuery({
    queryKey: ['accessories', 'catalogue', ...scope, query],
    queryFn: ({ signal }) => fetchAccessoryCatalogue(query, signal),
    placeholderData: keepPreviousData,
    retry: retryRpcRead,
  });
  const urls =
    useObjectImageUrls((catalogue.data?.rows ?? []).map((row) => row.image_object_file_id)).data ??
    {};
  if (catalogue.isPending)
    return (
      <div className="space-y-5">
        <div className={cn('grid gap-2.5', kpiGridColumns(3))}>
          {Array.from({ length: 3 }, (_, index) => (
            <Skeleton key={index} className="h-[118px] rounded-xl" />
          ))}
        </div>
        <Skeleton className="h-80 rounded-xl" />
      </div>
    );
  if (catalogue.isError || !catalogue.data)
    return (
      <ErrorState
        title="The catalogue could not be loaded"
        reference="GDM-ACCESSORY-CATALOGUE"
        onRetry={() => void catalogue.refetch()}
        retrying={catalogue.isFetching}
      />
    );
  const data = catalogue.data;
  return (
    <div className="space-y-5">
      <KpiGrid
        metrics={[
          {
            label: 'Items',
            value: String(data.kpis.items),
            helper: `${data.kpis.active} active`,
            icon: Boxes,
            tone: 'bg-blue-50 text-blue-700',
          },
          {
            label: 'Packs',
            value: String(data.kpis.packs),
            helper: 'Active, across models',
            icon: Layers,
            tone: 'bg-violet-50 text-violet-700',
          },
          {
            label: 'Stock value',
            value: rupees(data.kpis.stock_value),
            helper: 'At our cost, your branches',
            icon: IndianRupee,
            tone: 'bg-emerald-50 text-emerald-700',
          },
        ]}
      />
      <Card className="sales-consultant-list-card overflow-hidden border-slate-200/90 shadow-none">
        <CardContent className="p-0">
          <div className="grid gap-3 border-b p-4 sm:grid-cols-2 xl:grid-cols-[1.8fr_1fr_1fr_auto]">
            <label className="grid min-w-0 gap-1.5 text-xs font-medium text-label">
              Search
              <div className="relative">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input
                  className="h-9 bg-white pr-8 pl-8 text-xs"
                  placeholder="Name or part number"
                  value={searchText}
                  onChange={(event) => {
                    setSearchText(event.target.value);
                    setPage(1);
                  }}
                />
                {searchText ? (
                  <button
                    type="button"
                    aria-label="Clear search"
                    onClick={() => setSearchText('')}
                    className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-slate-400 hover:bg-slate-100"
                  >
                    <X className="size-3.5" />
                  </button>
                ) : null}
              </div>
            </label>
            <label className="grid min-w-0 gap-1.5 text-xs font-medium text-label">
              Category
              <Select
                value={category || 'all'}
                onValueChange={(value) => {
                  setCategory(value === 'all' ? '' : String(value));
                  setPage(1);
                }}
              >
                <SelectTrigger
                  className="h-9 w-full bg-white text-xs [&>span]:truncate"
                  aria-label="Category"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All categories</SelectItem>
                  {(categories.data?.categories ?? []).map((item) => (
                    <SelectItem key={item.key} value={item.key}>
                      {item.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
            <label className="grid min-w-0 gap-1.5 text-xs font-medium text-label">
              Fits
              <Select
                value={modelId || 'all'}
                onValueChange={(value) => {
                  setModelId(value === 'all' ? '' : String(value));
                  setPage(1);
                }}
              >
                <SelectTrigger
                  className="h-9 w-full bg-white text-xs [&>span]:truncate"
                  aria-label="Model"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">Any model</SelectItem>
                  {data.models.map((model) => (
                    <SelectItem key={model.id} value={model.id}>
                      {model.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
            {data.can_edit || searchText || category || modelId ? (
              <div className="flex items-end gap-2">
                {searchText || category || modelId ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      setSearchText('');
                      setCategory('');
                      setModelId('');
                      setPage(1);
                    }}
                  >
                    Clear filters
                  </Button>
                ) : null}
                {data.can_edit ? (
                  <Button size="sm" onClick={() => setEditing('new')}>
                    <Plus className="size-3.5" />
                    Add item
                  </Button>
                ) : null}
              </div>
            ) : null}
          </div>
          {data.rows.length === 0 ? (
            <div className="m-4 rounded-md border border-dashed p-10 text-center text-sm text-muted-foreground">
              No items match. {data.can_edit ? '' : 'Ask for a missing item from Requests.'}
            </div>
          ) : (
            <div className={cn('overflow-x-auto', catalogue.isFetching && 'opacity-70')}>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Item</TableHead>
                    <TableHead>Category</TableHead>
                    <TableHead className="text-right">MRP</TableHead>
                    <TableHead className="text-right">Our cost</TableHead>
                    <TableHead className="text-right">Margin</TableHead>
                    <TableHead>Fits</TableHead>
                    <TableHead className="text-right">In stock</TableHead>
                    <TableHead>Customer pays</TableHead>
                    {data.can_edit ? <TableHead className="w-40" /> : null}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data.rows.map((row) => (
                    <TableRow
                      key={row.id}
                      className={cn('hover:bg-slate-50/80', !row.active && 'opacity-55')}
                    >
                      <TableCell className="max-w-72">
                        <div className="flex items-center gap-3">
                          {/* eslint-disable-next-line @next/next/no-img-element -- short-lived private URL */}
                          <img
                            src={
                              (row.image_object_file_id && urls[row.image_object_file_id]) ||
                              fallbackAccessoryImage(row.category)
                            }
                            alt=""
                            className="size-10 shrink-0 rounded-md border bg-white object-cover"
                          />
                          <span className="min-w-0">
                            <span className="block truncate text-sm font-medium text-heading">
                              {row.name}
                            </span>
                            <span className="block text-[11px] text-muted-foreground">
                              {row.part_number}
                              {row.oem ? ' · OEM' : ' · aftermarket'}
                              {row.hsn_code ? ` · HSN ${row.hsn_code}` : ''}
                              {!row.active ? ' · switched off' : ''}
                            </span>
                          </span>
                        </div>
                      </TableCell>
                      <TableCell className="text-xs">{categoryLabel(row.category)}</TableCell>
                      <TableCell className="text-right text-xs tabular-nums">
                        {rupees(row.price)}
                      </TableCell>
                      <TableCell className="text-right text-xs tabular-nums">
                        {row.cost_price !== null ? rupees(row.cost_price) : '—'}
                      </TableCell>
                      <TableCell className="text-right text-xs tabular-nums">
                        {row.margin_pct !== null ? `${row.margin_pct}%` : '—'}
                      </TableCell>
                      <TableCell className="max-w-48 text-xs">
                        <span
                          className="block truncate"
                          title={row.fits.map((model) => model.name).join(', ')}
                        >
                          {row.fits.length === 0
                            ? 'Every model'
                            : row.fits.map((model) => model.name).join(', ')}
                        </span>
                      </TableCell>
                      <TableCell className="text-right text-xs tabular-nums">
                        {row.stock_quantity}
                      </TableCell>
                      <TableCell className="text-xs">
                        <AccessoryFreeSummary row={row} />
                      </TableCell>
                      {data.can_edit ? (
                        <TableCell className="whitespace-nowrap">
                          <Button size="sm" variant="ghost" onClick={() => setEditing(row)}>
                            Edit
                          </Button>
                          <Button size="sm" variant="ghost" onClick={() => setFreeFor(row)}>
                            Free / paid
                          </Button>
                        </TableCell>
                      ) : null}
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
          <TablePagination
            page={page}
            pageSize={pageSize}
            total={data.total}
            onPageChange={setPage}
            onPageSizeChange={(size) => {
              setPageSize(size as 25 | 50 | 100);
              setPage(1);
            }}
          />
        </CardContent>
      </Card>
      {editing ? (
        <ItemDialog
          item={editing === 'new' ? null : editing}
          models={data.models}
          onClose={() => setEditing(null)}
        />
      ) : null}
      {freeFor ? <AccessoryFreeDialog item={freeFor} onClose={() => setFreeFor(null)} /> : null}
    </div>
  );
}

function ItemDialog({
  item,
  models,
  onClose,
}: {
  item: CatalogueRow | null;
  models: Array<{ id: string; name: string }>;
  onClose: () => void;
}) {
  const session = useWorkspaceSession();
  const [name, setName] = useState(item?.name ?? '');
  const [partNumber, setPartNumber] = useState(item?.part_number ?? '');
  const [category, setCategory] = useState(item?.category ?? 'EXTERIOR');
  const [price, setPrice] = useState(item ? String(item.price) : '');
  const [cost, setCost] = useState(
    item?.cost_price !== null && item ? String(item.cost_price) : '',
  );
  const [hsn, setHsn] = useState(item?.hsn_code ?? '');
  const [description, setDescription] = useState(item?.description ?? '');
  const [oem, setOem] = useState(item?.oem ?? true);
  const [active, setActive] = useState(item?.active ?? true);
  const [fits, setFits] = useState<string[]>(item?.fits.map((model) => model.id) ?? []);
  const [file, setFile] = useState<File | null>(null);
  const [clearImage, setClearImage] = useState(false);
  const input = useRef<HTMLInputElement | null>(null);
  const preview = useMemo(() => (file ? URL.createObjectURL(file) : null), [file]);
  useEffect(
    () => () => {
      if (preview) URL.revokeObjectURL(preview);
    },
    [preview],
  );
  const save = useAccessoriesAction(
    async () => {
      let imageId: string | null = null;
      if (file && session?.organizationId) {
        try {
          imageId = await uploadPrivateImage({
            organizationId: session.organizationId,
            branchId: null,
            resourceType: 'organization',
            resourceId: session.organizationId,
            file,
          });
        } catch (error) {
          toast.add({
            type: 'warning',
            title: 'Item saved without the photo',
            description: imageUploadMessage(error),
          });
        }
      }
      return saveAccessoryItem({
        accessoryId: item?.id ?? null,
        item: {
          name: name.trim(),
          part_number: partNumber.trim(),
          category,
          price: Number(price),
          cost_price: cost === '' ? null : Number(cost),
          hsn_code: hsn.trim() || null,
          description: description.trim() || null,
          oem,
          active,
          image_object_file_id: imageId,
          clear_image: !imageId && clearImage,
          fits,
        },
      });
    },
    item ? 'Item saved' : 'Item added',
    onClose,
  );
  const priceValue = Number(price);
  const costValue = cost === '' ? null : Number(cost);
  const valid =
    name.trim().length >= 2 &&
    partNumber.trim().length >= 2 &&
    priceValue > 0 &&
    (costValue === null || (costValue >= 0 && costValue <= priceValue));
  return (
    <FormDialog
      open
      onOpenChange={(value) => !value && onClose()}
      title={item ? `Edit ${item.name}` : 'Add an accessory'}
      description="MRP is what the customer pays before any discount. Our cost stays inside the desk."
      size="lg"
      submitLabel="Save item"
      pending={save.isPending}
      submitDisabled={!valid}
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate(undefined);
      }}
    >
      <FormDialogSection title="Item" columns={2}>
        <FormDialogField label="Name" required className="sm:col-span-2">
          <Input value={name} maxLength={160} onChange={(event) => setName(event.target.value)} />
        </FormDialogField>
        <FormDialogField label="Part number" required>
          <Input
            value={partNumber}
            maxLength={60}
            onChange={(event) => setPartNumber(event.target.value)}
          />
        </FormDialogField>
        <FormDialogField label="Category" required>
          <AccessoryCategorySelect value={category} onChange={setCategory} />
        </FormDialogField>
        <FormDialogField label="MRP (₹)" required>
          <Input
            type="number"
            min={1}
            value={price}
            onChange={(event) => setPrice(event.target.value)}
          />
        </FormDialogField>
        <FormDialogField label="Our cost (₹)" optional hint="From the supplier invoice">
          <Input
            type="number"
            min={0}
            value={cost}
            onChange={(event) => setCost(event.target.value)}
          />
        </FormDialogField>
        <FormDialogField label="HSN code" optional>
          <Input value={hsn} maxLength={12} onChange={(event) => setHsn(event.target.value)} />
        </FormDialogField>
        <FormDialogField label="Photo" optional>
          <div className="flex items-center gap-2">
            <input
              ref={input}
              type="file"
              accept="image/*"
              className="hidden"
              onChange={(event) => {
                setFile(event.target.files?.[0] ?? null);
                event.target.value = '';
              }}
            />
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => input.current?.click()}
            >
              {file ? 'Change photo' : 'Choose photo'}
            </Button>
            {preview ? (
              // eslint-disable-next-line @next/next/no-img-element -- local preview
              <img src={preview} alt="" className="size-9 rounded border object-cover" />
            ) : item?.image_object_file_id && !clearImage ? (
              <Button type="button" variant="ghost" size="sm" onClick={() => setClearImage(true)}>
                Remove photo
              </Button>
            ) : null}
          </div>
        </FormDialogField>
        <FormDialogField label="Description" optional className="sm:col-span-2">
          <Textarea
            value={description}
            maxLength={1000}
            onChange={(event) => setDescription(event.target.value)}
          />
        </FormDialogField>
        <FormDialogCheckbox
          checked={oem}
          onCheckedChange={setOem}
          label="Genuine (OEM) part"
          description="Untick for aftermarket items."
        />
        <FormDialogCheckbox
          checked={active}
          onCheckedChange={setActive}
          label="Active"
          description="Switched-off items cannot be picked on quotations or sold."
        />
      </FormDialogSection>
      <FormDialogSection title="Fits these models" columns={2}>
        <p className="col-span-full text-xs text-muted-foreground">
          Tick none if it fits every model (mats, perfumes, care kits).
        </p>
        {models.map((model) => (
          <label key={model.id} className="flex items-center gap-2 text-sm">
            <Checkbox
              checked={fits.includes(model.id)}
              onCheckedChange={(checked) =>
                setFits((current) =>
                  checked ? [...current, model.id] : current.filter((id) => id !== model.id),
                )
              }
            />
            {model.name}
          </label>
        ))}
      </FormDialogSection>
    </FormDialog>
  );
}

// ------------------------------------------------------------------ packs
function PacksTab() {
  const session = useWorkspaceSession();
  const scope = workspaceQueryScope(session);
  const [modelId, setModelId] = useState('');
  const [editing, setEditing] = useState<AccessoryPack | 'new' | null>(null);
  const packs = useQuery({
    queryKey: ['accessories', 'packs', ...scope, modelId],
    queryFn: ({ signal }) => fetchAccessoryPacks(modelId || null, signal),
    retry: retryRpcRead,
  });
  const models = useQuery({
    queryKey: ['accessories', 'catalogue', ...scope, 'models'],
    queryFn: ({ signal }) =>
      fetchAccessoryCatalogue(
        { category: '', search: '', modelId: '', page: 1, pageSize: 25 },
        signal,
      ),
    staleTime: 5 * 60_000,
  });
  if (packs.isPending) return <Skeleton className="h-72 rounded-xl" />;
  if (packs.isError || !packs.data)
    return (
      <ErrorState
        title="Packs could not be loaded"
        reference="GDM-ACCESSORY-PACKS"
        onRetry={() => void packs.refetch()}
        retrying={packs.isFetching}
      />
    );
  const modelList = models.data?.models ?? [];
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Select
          value={modelId || 'all'}
          onValueChange={(value) => setModelId(value === 'all' ? '' : String(value))}
        >
          <SelectTrigger className="h-9 w-56 bg-white text-xs [&>span]:truncate" aria-label="Model">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All models</SelectItem>
            {modelList.map((model) => (
              <SelectItem key={model.id} value={model.id}>
                {model.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {packs.data.can_edit ? (
          <Button size="sm" onClick={() => setEditing('new')}>
            <Plus className="size-3.5" />
            New pack
          </Button>
        ) : null}
      </div>
      {packs.data.rows.length === 0 ? (
        <div className="rounded-md border border-dashed p-10 text-center text-sm text-muted-foreground">
          No packs yet. A pack is a set of items for one model at one price, like “Essential” or
          “Premium”, that Sales picks on the quotation.
        </div>
      ) : (
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
          {packs.data.rows.map((pack) => (
            <Card
              key={pack.id}
              className={cn('border-slate-200/90 shadow-none', !pack.active && 'opacity-60')}
            >
              <CardContent className="space-y-3 p-4">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <p className="flex items-center gap-1.5 text-sm font-semibold text-heading">
                      <Package className="size-4 text-violet-600" />
                      {pack.name}
                    </p>
                    <p className="text-xs text-muted-foreground">{pack.model_name}</p>
                  </div>
                  <div className="text-right">
                    <p className="text-sm font-semibold tabular-nums text-heading">
                      {rupees(pack.price)}
                    </p>
                    {pack.mrp_total > pack.price ? (
                      <p className="text-[11px] text-muted-foreground line-through">
                        {rupees(pack.mrp_total)}
                      </p>
                    ) : null}
                  </div>
                </div>
                <ul className="space-y-1 text-xs">
                  {pack.items.map((item) => (
                    <li key={item.accessory_id} className="flex justify-between gap-2">
                      <span className="truncate">
                        {item.name}
                        {item.quantity > 1 ? ` × ${item.quantity}` : ''}
                      </span>
                      <span className="shrink-0 tabular-nums text-muted-foreground">
                        {rupees(item.price * item.quantity)}
                      </span>
                    </li>
                  ))}
                </ul>
                <div className="flex items-center justify-between border-t pt-2 text-[11px] text-muted-foreground">
                  <span>
                    {pack.sold_month} {pack.sold_month === 1 ? 'car' : 'cars'} this month
                    {!pack.active ? ' · switched off' : ''}
                  </span>
                  {packs.data.can_edit ? (
                    <Button size="sm" variant="ghost" onClick={() => setEditing(pack)}>
                      Edit
                    </Button>
                  ) : null}
                </div>
              </CardContent>
            </Card>
          ))}
        </div>
      )}
      {editing ? (
        <PackDialog
          pack={editing === 'new' ? null : editing}
          models={modelList}
          defaultModel={modelId}
          onClose={() => setEditing(null)}
        />
      ) : null}
    </div>
  );
}

type PackLine = { accessory_id: string; name: string; price: number; quantity: string };

function PackDialog({
  pack,
  models,
  defaultModel,
  onClose,
}: {
  pack: AccessoryPack | null;
  models: Array<{ id: string; name: string }>;
  defaultModel: string;
  onClose: () => void;
}) {
  const [modelId, setModelId] = useState(pack?.model_id ?? defaultModel);
  const [name, setName] = useState(pack?.name ?? '');
  const [price, setPrice] = useState(pack ? String(pack.price) : '');
  const [active, setActive] = useState(pack?.active ?? true);
  const [lines, setLines] = useState<PackLine[]>(
    pack?.items.map((item) => ({
      accessory_id: item.accessory_id,
      name: item.name,
      price: item.price,
      quantity: String(item.quantity),
    })) ?? [],
  );
  const [itemText, setItemText] = useState('');
  const itemSearch = useDebouncedValue(itemText, 300);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const items = useQuery({
    queryKey: ['accessories', 'picker', modelId, null, itemSearch],
    queryFn: ({ signal }) =>
      fetchAccessoryPicker({ model: null, modelId, branchId: null, search: itemSearch }, signal),
    enabled: Boolean(modelId),
  });
  const save = useAccessoriesAction(
    saveAccessoryPack,
    (input) => (input.remove ? 'Pack removed' : 'Pack saved'),
    onClose,
  );
  const mrpTotal = lines.reduce((sum, line) => sum + line.price * (Number(line.quantity) || 0), 0);
  const priceValue = Number(price);
  const valid =
    Boolean(modelId) &&
    name.trim().length >= 2 &&
    priceValue > 0 &&
    lines.length > 0 &&
    lines.every((line) => Number.isInteger(Number(line.quantity)) && Number(line.quantity) >= 1);
  return (
    <FormDialog
      open
      onOpenChange={(value) => !value && onClose()}
      title={pack ? `Edit ${pack.name}` : 'New pack'}
      description="Sales picks the pack on the quotation; the booking copies every item to the fitting job."
      size="lg"
      submitLabel="Save pack"
      pending={save.isPending}
      submitDisabled={!valid}
      footerExtra={
        pack ? (
          <Button
            type="button"
            variant="ghost"
            className="mr-auto text-destructive"
            disabled={save.isPending}
            onClick={() =>
              confirmDelete
                ? save.mutate({ packId: pack.id, version: pack.version, pack: null, remove: true })
                : setConfirmDelete(true)
            }
          >
            <Trash2 className="size-4" />
            {confirmDelete ? 'Click again to remove' : 'Remove pack'}
          </Button>
        ) : null
      }
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate({
          packId: pack?.id ?? null,
          version: pack?.version ?? null,
          pack: {
            model_id: modelId,
            name: name.trim(),
            price: priceValue,
            active,
            items: lines.map((line) => ({
              accessory_id: line.accessory_id,
              quantity: Number(line.quantity),
            })),
          },
        });
      }}
    >
      <FormDialogSection title="Pack" columns={2}>
        <FormDialogField label="Model" required>
          <Select value={modelId} onValueChange={(value) => setModelId(String(value))}>
            <SelectTrigger className="w-full [&>span]:truncate" aria-label="Model">
              <SelectValue placeholder="Pick a model" />
            </SelectTrigger>
            <SelectContent>
              {models.map((model) => (
                <SelectItem key={model.id} value={model.id}>
                  {model.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </FormDialogField>
        <FormDialogField label="Name" required>
          <Input
            value={name}
            maxLength={80}
            placeholder="e.g. Essential"
            onChange={(event) => setName(event.target.value)}
          />
        </FormDialogField>
        <FormDialogField
          label="Pack price (₹)"
          required
          hint={mrpTotal > 0 ? `Items at MRP: ${rupees(mrpTotal)}` : undefined}
        >
          <Input
            type="number"
            min={1}
            value={price}
            onChange={(event) => setPrice(event.target.value)}
          />
        </FormDialogField>
        <FormDialogCheckbox
          checked={active}
          onCheckedChange={setActive}
          label="Active"
          description="Switched-off packs are not offered on new quotations."
        />
      </FormDialogSection>
      <FormDialogSection title="Items in the pack" columns={1}>
        <Input
          value={itemText}
          onChange={(event) => setItemText(event.target.value)}
          placeholder={modelId ? 'Add an item that fits this model' : 'Pick the model first'}
          disabled={!modelId}
          aria-label="Search items"
        />
        {modelId && itemText ? (
          <div className="max-h-40 overflow-y-auto rounded-lg border">
            {(items.data?.items ?? [])
              .filter((item) => !lines.some((line) => line.accessory_id === item.id))
              .slice(0, 20)
              .map((item) => (
                <button
                  type="button"
                  key={item.id}
                  onClick={() => {
                    setLines((current) => [
                      ...current,
                      { accessory_id: item.id, name: item.name, price: item.price, quantity: '1' },
                    ]);
                    setItemText('');
                  }}
                  className="flex w-full items-center justify-between gap-3 border-b px-3 py-2 text-left text-xs last:border-b-0 hover:bg-slate-50"
                >
                  <span className="font-medium text-heading">{item.name}</span>
                  <span className="tabular-nums">{rupees(item.price)}</span>
                </button>
              ))}
          </div>
        ) : null}
        {lines.map((line, index) => (
          <div key={line.accessory_id} className="flex items-center justify-between gap-3 text-sm">
            <span className="min-w-0 truncate">
              {line.name}{' '}
              <span className="text-xs text-muted-foreground">{rupees(line.price)}</span>
            </span>
            <span className="flex shrink-0 items-center gap-1">
              <Input
                type="number"
                min={1}
                className="h-8 w-16 text-xs"
                aria-label={`Quantity of ${line.name}`}
                value={line.quantity}
                onChange={(event) =>
                  setLines((current) =>
                    current.map((item, at) =>
                      at === index ? { ...item, quantity: event.target.value } : item,
                    ),
                  )
                }
              />
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="size-7"
                aria-label={`Remove ${line.name}`}
                onClick={() => setLines((current) => current.filter((_item, at) => at !== index))}
              >
                <Trash2 className="size-3.5" />
              </Button>
            </span>
          </div>
        ))}
      </FormDialogSection>
    </FormDialog>
  );
}

// ------------------------------------------------------------------ categories
function CategoriesTab() {
  const client = useQueryClient();
  const categories = useAccessoryCategories();
  const [name, setName] = useState('');
  const add = useMutation({
    meta: { toast: false },
    mutationFn: () => addAccessoryCategory(name.trim()),
    onSuccess: async (category) => {
      toast.add({ type: 'success', title: `${category.name} added` });
      setName('');
      await client.invalidateQueries({ queryKey: accessoryCategoriesQueryKey });
    },
    onError: (error) =>
      toast.add({ type: 'error', title: 'Not added', description: accessoriesErrorText(error) }),
  });
  if (categories.isPending) return <Skeleton className="h-48 rounded-xl" />;
  if (categories.isError || !categories.data)
    return (
      <ErrorState
        title="Categories could not be loaded"
        reference="GDM-ACCESSORY-CATEGORIES"
        onRetry={() => void categories.refetch()}
        retrying={categories.isFetching}
      />
    );
  return (
    <Card className="border-slate-200/90 shadow-none">
      <CardContent className="space-y-4 p-4">
        <div className="flex flex-wrap gap-2">
          {categories.data.categories.map((category) => (
            <Badge key={category.key} variant="secondary" className="rounded px-2.5 py-1 text-xs">
              {category.name}
            </Badge>
          ))}
        </div>
        {categories.data.can_add ? (
          <form
            className="flex max-w-md items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              add.mutate();
            }}
          >
            <Input
              value={name}
              maxLength={40}
              placeholder="New category, e.g. Car care"
              onChange={(event) => setName(event.target.value)}
              aria-label="New category"
            />
            <Button type="submit" size="sm" disabled={name.trim().length < 2 || add.isPending}>
              Add
            </Button>
          </form>
        ) : (
          <p className="text-xs text-muted-foreground">
            Only the Accessories Manager adds categories. Ask for one when adding an item request.
          </p>
        )}
      </CardContent>
    </Card>
  );
}
