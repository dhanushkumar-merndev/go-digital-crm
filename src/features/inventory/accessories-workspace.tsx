'use client';

import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Box,
  CheckCircle2,
  ImagePlus,
  Package,
  Plus,
  Search,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { CatalogThumbnail } from '@/components/shared/catalog-thumbnail';
import { FormDialog, FormDialogField, FormDialogSection } from '@/components/shared/form-dialog';
import { KpiGrid } from '@/components/shared/kpi-grid';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { UnderlineTabs } from '@/components/shared/underline-tabs';
import {
  AccessoryBranchStockPanel,
  AccessoryFitmentPanel,
  AccessoryMovementPanel,
} from './accessory-stock-panels';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { StatusBadge } from '@/components/shared/status-badge';
import { TablePagination, type TablePageSize } from '@/components/shared/table-pagination';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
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
import { toast } from '@/components/ui/toast';
import { useDebouncedValue } from '@/hooks/use-debounced-value';
import type { Metric, PageSpec } from '@/lib/domain';
import { formatCurrency, formatNumber, formatPercent } from '@/lib/format';
import {
  imageUploadMessage,
  resolveEntityImageUrl,
  uploadPrivateImage,
  useObjectImageUrls,
} from '@/lib/media-urls';
import { fallbackAccessoryImage } from '@/lib/vehicle-image';
import {
  fetchAccessoriesCatalog,
  upsertAccessory,
  type AccessoryCategory,
  type AccessoryRecord,
} from './accessories-api';

function categoryLabel(value: AccessoryCategory) {
  return categories.find((category) => category.value === value)?.label ?? value;
}

const categories: Array<{ value: AccessoryCategory | 'ALL'; label: string }> = [
  { value: 'ALL', label: 'All categories' },
  { value: 'EXTERIOR', label: 'Exterior' },
  { value: 'INTERIOR', label: 'Interior' },
  { value: 'ELECTRICAL', label: 'Electrical' },
  { value: 'CAR_CARE', label: 'Car care' },
  { value: 'SAFETY_UTILITY', label: 'Safety & Utility' },
];

type AccessoryTab = 'catalogue' | 'stock' | 'fitment' | 'movements';

const accessorySaveMessages: Record<string, string> = {
  INVALID_ACCESSORY_DATA: 'Check the name, part number, price and stock, then save again.',
  ACCESSORIES_PERMISSION_REQUIRED: 'Your role cannot change the accessory catalogue.',
  INVENTORY_MANAGE_PERMISSION_REQUIRED: 'Your role cannot change the accessory catalogue.',
  INVENTORY_VERSION_CONFLICT: 'Someone else changed this accessory. Close and open it again.',
  ACCESSORY_NOT_FOUND: 'This accessory no longer exists. Refresh the list.',
};

function accessorySaveMessage(error: unknown) {
  const raw = error instanceof Error ? error.message : '';
  const code = Object.keys(accessorySaveMessages).find((key) => raw.includes(key));
  if (code) return accessorySaveMessages[code];
  if (/duplicate|unique/i.test(raw)) return 'An accessory with this part number already exists.';
  return 'Something went wrong while saving. Try again.';
}

export function AccessoriesWorkspace({ spec }: { spec: PageSpec }) {
  const session = useWorkspaceSession();
  const [tab, setTab] = useState<AccessoryTab>('catalogue');
  const [selectedCategory, setSelectedCategory] = useState<AccessoryCategory | 'ALL'>('ALL');
  const [search, setSearch] = useState('');
  const debouncedSearch = useDebouncedValue(search.trim());
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<TablePageSize>(25);
  const [isCreateOpen, setIsCreateOpen] = useState(false);
  const [editingItem, setEditingItem] = useState<AccessoryRecord | null>(null);

  // Form State
  const [formName, setFormName] = useState('');
  const [formPartNumber, setFormPartNumber] = useState('');
  const [formCategory, setFormCategory] = useState<AccessoryCategory>('EXTERIOR');
  const [formPrice, setFormPrice] = useState('1500');
  const [formStock, setFormStock] = useState('10');
  const [formOem, setFormOem] = useState(true);
  const [pendingFile, setPendingFile] = useState<File | null>(null);
  const [clearExistingImage, setClearExistingImage] = useState(false);
  const photoInputRef = useRef<HTMLInputElement | null>(null);

  const previewUrl = useMemo(
    () => (pendingFile ? URL.createObjectURL(pendingFile) : null),
    [pendingFile],
  );
  useEffect(() => {
    return () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
    };
  }, [previewUrl]);

  const client = useQueryClient();
  const categoryParam = selectedCategory === 'ALL' ? null : selectedCategory;

  const catalogQuery = useQuery({
    queryKey: [
      'accessories-catalog',
      ...workspaceQueryScope(session),
      categoryParam,
      debouncedSearch,
      page,
      pageSize,
    ],
    queryFn: ({ signal }) =>
      fetchAccessoriesCatalog(categoryParam, debouncedSearch, page, pageSize, signal),
    placeholderData: keepPreviousData,
    staleTime: 30_000,
  });

  const objectUrls = useObjectImageUrls(
    (catalogQuery.data?.records ?? []).map((item) => item.image_object_file_id),
  ).data;

  const saveMutation = useMutation({
    meta: { toast: false },
    mutationFn: async () => {
      let imageObjectFileId: string | null = null;
      let photoProblem: string | null = null;
      if (pendingFile && session?.organizationId) {
        // A photo that fails must not lose the rest of the form: save without it and say so.
        try {
          imageObjectFileId = await uploadPrivateImage({
            organizationId: session.organizationId,
            branchId: null,
            resourceType: 'organization',
            resourceId: session.organizationId,
            file: pendingFile,
          });
        } catch (error) {
          photoProblem = imageUploadMessage(error);
        }
      }
      const saved = await upsertAccessory({
        id: editingItem?.id,
        name: formName,
        partNumber: formPartNumber,
        category: formCategory,
        price: Number.parseFloat(formPrice) || 0,
        stockQuantity: Number.parseInt(formStock, 10) || 0,
        oem: formOem,
        imageObjectFileId,
        clearImage: !imageObjectFileId && clearExistingImage,
      });
      return { saved, photoProblem };
    },
    onSuccess: ({ photoProblem }) => {
      toast.add(
        photoProblem
          ? {
              type: 'warning',
              title: `${formName} saved without the photo`,
              description: `${photoProblem} Open Edit to add the photo later.`,
            }
          : {
              type: 'success',
              title: editingItem ? 'Accessory updated' : 'Accessory added',
              description: `${formName} has been saved to the dealership catalog.`,
            },
      );
      setIsCreateOpen(false);
      setEditingItem(null);
      setPendingFile(null);
      setClearExistingImage(false);
      void client.invalidateQueries({ queryKey: ['accessories-catalog'] });
    },
    onError: (err: unknown) => {
      toast.add({
        type: 'error',
        title: 'The accessory was not saved',
        description: accessorySaveMessage(err),
      });
    },
  });

  function openCreateDialog() {
    setEditingItem(null);
    setFormName('');
    setFormPartNumber('');
    setFormCategory('EXTERIOR');
    setFormPrice('1500');
    setFormStock('10');
    setFormOem(true);
    setPendingFile(null);
    setClearExistingImage(false);
    setIsCreateOpen(true);
  }

  function openEditDialog(item: AccessoryRecord) {
    setEditingItem(item);
    setFormName(item.name);
    setFormPartNumber(item.part_number);
    setFormCategory(item.category);
    setFormPrice(String(item.price));
    setFormStock(String(item.stock_quantity));
    setFormOem(item.oem);
    setPendingFile(null);
    setClearExistingImage(false);
    setIsCreateOpen(true);
  }

  const kpis = catalogQuery.data?.kpis;
  const metrics: Metric[] = [
    {
      label: 'Catalog items',
      value: formatNumber(kpis?.total_items ?? 0),
      icon: Package,
      tone: 'blue',
    },
    {
      label: 'Active items',
      value: formatNumber(kpis?.active_items ?? 0),
      icon: CheckCircle2,
      tone: 'emerald',
    },
    {
      label: 'Low stock',
      value: formatNumber(kpis?.low_stock ?? 0),
      helper: '3 or fewer in stock',
      icon: Box,
      tone: (kpis?.low_stock ?? 0) > 0 ? 'amber' : 'emerald',
    },
    {
      label: 'OEM certified',
      value: kpis?.active_items ? formatPercent((kpis.oem_items / kpis.active_items) * 100) : '—',
      helper: `${formatNumber(kpis?.oem_items ?? 0)} of the active items`,
      icon: ShieldCheck,
      tone: 'violet',
    },
  ];

  const dialogThumbSrc =
    previewUrl ??
    (clearExistingImage
      ? fallbackAccessoryImage(formCategory)
      : resolveEntityImageUrl({
          objectFileId: editingItem?.image_object_file_id,
          objectUrls,
          fallback: fallbackAccessoryImage(formCategory),
        }));

  const hasCustomDialogImage = Boolean(
    previewUrl || (editingItem?.image_object_file_id && !clearExistingImage),
  );

  return (
    <PageShell>
      <PageHeader
        spec={{ ...spec, primaryAction: undefined }}
        actions={
          tab === 'catalogue' ? (
            <Button className="shrink-0" onClick={openCreateDialog}>
              <Plus className="size-4" /> Add accessory
            </Button>
          ) : undefined
        }
      />

      <UnderlineTabs
        ariaLabel="Accessories views"
        value={tab}
        onValueChange={setTab}
        tabs={[
          { value: 'catalogue', label: 'Catalogue' },
          { value: 'stock', label: 'Branch stock' },
          { value: 'fitment', label: 'To fit' },
          { value: 'movements', label: 'Movements' },
        ]}
      />

      {tab === 'stock' ? <AccessoryBranchStockPanel /> : null}
      {tab === 'fitment' ? <AccessoryFitmentPanel /> : null}
      {tab === 'movements' ? <AccessoryMovementPanel /> : null}
      {tab === 'catalogue' ? (
        <>
          <KpiGrid metrics={metrics} />

          <div>
            <Card className="sales-consultant-list-card overflow-hidden border-slate-200/90 shadow-none">
              <CardHeader className="border-b border-slate-100 bg-white p-4">
                <div className="grid grid-cols-1 items-end gap-2.5 sm:grid-cols-[2fr_1fr_auto]">
                  <label className="grid min-w-0 gap-1 text-[10px] font-medium text-label">
                    Search
                    <div className="relative">
                      <Search className="absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                      <Input
                        className="h-8 bg-white pl-8 text-[10px]"
                        placeholder="Accessory name or part number"
                        value={search}
                        onChange={(e) => {
                          setSearch(e.target.value);
                          setPage(1);
                        }}
                      />
                    </div>
                  </label>
                  <label className="grid min-w-0 gap-1 text-[10px] font-medium text-label">
                    Category
                    <Select
                      value={selectedCategory}
                      onValueChange={(value) => {
                        setSelectedCategory(value as typeof selectedCategory);
                        setPage(1);
                      }}
                    >
                      <SelectTrigger className="h-8 w-full" aria-label="Category">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {categories.map((cat) => (
                          <SelectItem key={cat.value} value={cat.value}>
                            {cat.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </label>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-8"
                    disabled={!search && selectedCategory === 'ALL'}
                    onClick={() => {
                      setSearch('');
                      setSelectedCategory('ALL');
                      setPage(1);
                    }}
                  >
                    Clear
                  </Button>
                </div>
              </CardHeader>

              <CardContent className="p-0">
                <Table className="[&_th]:px-3 [&_td]:px-3 [&_th:first-child]:pl-4 [&_td:first-child]:pl-4 [&_th:last-child]:pr-4 [&_td:last-child]:pr-4">
                  <TableHeader>
                    <TableRow className="hover:bg-transparent">
                      <TableHead className="uppercase">Accessory</TableHead>
                      <TableHead className="uppercase">Part number</TableHead>
                      <TableHead className="uppercase">Category</TableHead>
                      <TableHead className="uppercase">Price</TableHead>
                      <TableHead className="uppercase">Stock</TableHead>
                      <TableHead className="uppercase">Type</TableHead>
                      <TableHead className="uppercase">Status</TableHead>
                      <TableHead className="text-right uppercase">Action</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {catalogQuery.isPending ? (
                      Array.from({ length: 6 }, (_, index) => (
                        <TableRow key={index}>
                          <TableCell colSpan={8}>
                            <Skeleton className="h-8 w-full" />
                          </TableCell>
                        </TableRow>
                      ))
                    ) : catalogQuery.isError && !catalogQuery.data ? (
                      <TableRow>
                        <TableCell colSpan={8} className="p-0">
                          <ErrorState
                            className="border-0"
                            title="The accessory catalog could not be loaded"
                            onRetry={() => void catalogQuery.refetch()}
                            retrying={catalogQuery.isFetching}
                          />
                        </TableCell>
                      </TableRow>
                    ) : catalogQuery.data?.records.length ? (
                      catalogQuery.data.records.map((item) => {
                        const thumbSrc = resolveEntityImageUrl({
                          objectFileId: item.image_object_file_id,
                          objectUrls,
                          fallback: fallbackAccessoryImage(item.category),
                        });
                        return (
                          <TableRow key={item.id}>
                            <TableCell>
                              <div className="flex items-center gap-3">
                                <CatalogThumbnail src={thumbSrc} alt={item.name} size="md" square />
                                <span className="font-medium text-heading">{item.name}</span>
                              </div>
                            </TableCell>
                            <TableCell className="font-mono text-xs">{item.part_number}</TableCell>
                            <TableCell>
                              <Badge variant="outline" className="text-xs">
                                {categoryLabel(item.category)}
                              </Badge>
                            </TableCell>
                            <TableCell className="font-semibold tabular-nums">
                              {formatCurrency(item.price)}
                            </TableCell>
                            <TableCell>
                              <span
                                className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-semibold tabular-nums ${
                                  item.stock_quantity <= 3
                                    ? 'bg-rose-50 text-rose-700'
                                    : 'bg-emerald-50 text-emerald-700'
                                }`}
                              >
                                {item.stock_quantity} in stock
                              </span>
                            </TableCell>
                            <TableCell>
                              {item.oem ? (
                                <Badge variant="secondary" className="bg-blue-50 text-blue-700">
                                  OEM
                                </Badge>
                              ) : (
                                <Badge variant="outline">Aftermarket</Badge>
                              )}
                            </TableCell>
                            <TableCell>
                              <StatusBadge value={item.active ? 'Active' : 'Inactive'} />
                            </TableCell>
                            <TableCell className="text-right">
                              <Button
                                variant="ghost"
                                size="sm"
                                onClick={() => openEditDialog(item)}
                              >
                                Edit
                              </Button>
                            </TableCell>
                          </TableRow>
                        );
                      })
                    ) : (
                      <TableRow>
                        <TableCell colSpan={8} className="p-0">
                          <EmptyState
                            bare
                            icon={Package}
                            title="No accessories match these filters"
                            description="Try another category or search term, or add the item to the catalog."
                          />
                        </TableCell>
                      </TableRow>
                    )}
                  </TableBody>
                </Table>

                <TablePagination
                  className="border-t"
                  page={page}
                  pageSize={pageSize}
                  total={catalogQuery.data?.total ?? 0}
                  onPageChange={setPage}
                  onPageSizeChange={(size) => {
                    setPageSize(size);
                    setPage(1);
                  }}
                />
              </CardContent>
            </Card>
          </div>
        </>
      ) : null}

      <FormDialog
        open={isCreateOpen}
        onOpenChange={(next) => {
          if (!saveMutation.isPending) {
            if (!next) {
              setPendingFile(null);
              setClearExistingImage(false);
            }
            setIsCreateOpen(next);
          }
        }}
        size="lg"
        title={editingItem ? 'Edit Accessory' : 'Add New Accessory'}
        description="Configure the accessory photo, OEM part code, pricing, and stock quantity."
        submitLabel="Save Accessory"
        pendingLabel="Saving…"
        pending={saveMutation.isPending}
        onSubmit={(e) => {
          e.preventDefault();
          saveMutation.mutate();
        }}
      >
        <FormDialogSection
          title="Product image & identity"
          description="Upload a clear product photo (JPEG, PNG or WebP) or keep the category artwork."
        >
          <div className="flex flex-wrap items-center gap-4 sm:col-span-2">
            <CatalogThumbnail src={dialogThumbSrc} alt={formName || 'Accessory'} size="lg" square />
            <div className="space-y-1.5">
              <input
                ref={photoInputRef}
                type="file"
                accept="image/jpeg,image/png,image/webp"
                className="sr-only"
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  event.target.value = '';
                  if (!file) return;
                  setPendingFile(file);
                  setClearExistingImage(false);
                }}
              />
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-8 gap-1.5 bg-white text-xs"
                  onClick={() => photoInputRef.current?.click()}
                >
                  <ImagePlus className="size-3.5" />
                  {hasCustomDialogImage ? 'Replace photo' : 'Upload photo'}
                </Button>
                {hasCustomDialogImage ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-8 gap-1 px-2 text-xs text-muted-foreground hover:text-destructive"
                    onClick={() => {
                      setPendingFile(null);
                      setClearExistingImage(true);
                    }}
                  >
                    <Trash2 className="size-3.5" />
                    Remove
                  </Button>
                ) : null}
              </div>
              <p className="text-[11px] text-muted-foreground">
                {pendingFile ? pendingFile.name : 'Max 5 MB · JPEG, PNG or WebP'}
              </p>
            </div>
          </div>

          <FormDialogField label="Accessory Name" required className="sm:col-span-2">
            <Input
              id="acc-name"
              required
              value={formName}
              onChange={(e) => setFormName(e.target.value)}
              placeholder="e.g. 7D All-Weather Floor Mats"
            />
          </FormDialogField>

          <FormDialogField label="Part Number / SKU" required>
            <Input
              id="acc-part"
              required
              value={formPartNumber}
              onChange={(e) => setFormPartNumber(e.target.value)}
              placeholder="e.g. OEM-MAT-7D"
            />
          </FormDialogField>

          <FormDialogField label="Category" required>
            <Select
              value={formCategory}
              onValueChange={(val) => setFormCategory(val as AccessoryCategory)}
            >
              <SelectTrigger id="acc-cat" className="bg-white">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="EXTERIOR">Exterior</SelectItem>
                <SelectItem value="INTERIOR">Interior</SelectItem>
                <SelectItem value="ELECTRICAL">Electrical</SelectItem>
                <SelectItem value="CAR_CARE">Car Care</SelectItem>
                <SelectItem value="SAFETY_UTILITY">Safety & Utility</SelectItem>
              </SelectContent>
            </Select>
          </FormDialogField>
        </FormDialogSection>

        <FormDialogSection title="Pricing & stock">
          <FormDialogField label="Unit Price (₹)" required>
            <Input
              id="acc-price"
              type="number"
              required
              min="0"
              step="50"
              value={formPrice}
              onChange={(e) => setFormPrice(e.target.value)}
            />
          </FormDialogField>

          <FormDialogField
            label={editingItem ? 'Total stock (change it in Branch stock)' : 'Opening stock'}
            required={!editingItem}
            hint={
              editingItem ? undefined : 'Goes into the first branch; receive more in Branch stock'
            }
          >
            <Input
              id="acc-stock"
              type="number"
              required
              min="0"
              value={formStock}
              disabled={Boolean(editingItem)}
              onChange={(e) => setFormStock(e.target.value)}
            />
          </FormDialogField>

          <div className="flex items-center gap-2 pt-1 sm:col-span-2">
            <input
              type="checkbox"
              id="acc-oem"
              className="size-4 rounded border-gray-300"
              checked={formOem}
              onChange={(e) => setFormOem(e.target.checked)}
            />
            <Label htmlFor="acc-oem" className="cursor-pointer text-sm font-normal">
              OEM Certified Genuine Accessory
            </Label>
          </div>
        </FormDialogSection>
      </FormDialog>
    </PageShell>
  );
}
