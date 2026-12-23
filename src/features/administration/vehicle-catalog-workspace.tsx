'use client';

import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  BadgeCheck,
  CarFront,
  ClipboardCheck,
  Eye,
  EyeOff,
  ImagePlus,
  Plus,
  Search,
  Send,
  Trash2,
  X,
} from 'lucide-react';
import { useRef, useState } from 'react';
import { KpiGrid } from '@/components/shared/kpi-grid';
import { PageHeader } from '@/components/shared/page-header';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { TablePagination, type TablePageSize } from '@/components/shared/table-pagination';
import { Alert, AlertDescription } from '@/components/ui/alert';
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
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { ScrollArea } from '@/components/ui/scroll-area';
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
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';
import { toast } from '@/components/ui/toast';
import { useDebouncedValue } from '@/hooks/use-debounced-value';
import type { Metric, PageSpec } from '@/lib/domain';
import {
  standardVehicleSpecifications,
  vehicleSpecificationsSchema,
} from './vehicle-specifications';
import { VehicleSpecificationsEditor } from './vehicle-specifications-editor';
import {
  addCatalogEntryToMyModels,
  catalogErrorMessage,
  catalogImageMimeTypes,
  deleteCatalogEntry,
  fetchCatalogEntry,
  fetchCatalogImageUrls,
  fetchCatalogPage,
  removeCatalogImage,
  reviewCatalogEntry,
  saveCatalogEntry,
  setCatalogVisibility,
  submitCatalogEntry,
  uploadCatalogImage,
  type CatalogDraft,
  type CatalogEntry,
  type CatalogRow,
  type CatalogScope,
  type CatalogStatus,
} from './vehicle-catalog-api';

type Preset = 'DEALERSHIP' | 'PLATFORM';

const statusLabel: Record<CatalogStatus, string> = {
  DRAFT: 'Draft',
  SUBMITTED: 'Waiting for review',
  CHANGES_REQUESTED: 'Changes requested',
  APPROVED: 'Verified',
  REJECTED: 'Rejected',
};
const statusVariant: Record<
  CatalogStatus,
  'secondary' | 'warning' | 'info' | 'success' | 'destructive'
> = {
  DRAFT: 'secondary',
  SUBMITTED: 'info',
  CHANGES_REQUESTED: 'warning',
  APPROVED: 'success',
  REJECTED: 'destructive',
};

function CatalogStatusBadge({ status }: { status: CatalogStatus }) {
  return (
    <Badge variant={statusVariant[status]} className="gap-1 rounded px-2 py-0 text-[11px]">
      {status === 'APPROVED' ? <BadgeCheck className="size-3" /> : null}
      {statusLabel[status]}
    </Badge>
  );
}

const blankSpecs = () =>
  Object.fromEntries(standardVehicleSpecifications.map(([key]) => [key, ''])) as Record<
    string,
    unknown
  >;
const blankDraft = (): CatalogDraft => ({
  brand_name: '',
  model_name: '',
  body_type: '',
  description: '',
  variants: [{ name: '', specifications: blankSpecs() }],
  colours: [],
});
const draftFrom = (entry: CatalogEntry): CatalogDraft => ({
  brand_name: entry.brand_name,
  model_name: entry.model_name,
  body_type: entry.body_type ?? '',
  description: entry.description ?? '',
  variants: entry.variants.map((variant) => ({
    id: variant.id,
    name: variant.name,
    specifications: variant.specifications,
  })),
  colours: entry.colours.map((colour) => ({ name: colour.name, hex: colour.hex ?? '' })),
});

function useImageUrls(ids: string[]) {
  return useQuery({
    queryKey: ['vehicle-catalog-images', ids],
    queryFn: () => fetchCatalogImageUrls(ids),
    enabled: ids.length > 0,
    // Links last 10 minutes; refresh well before that.
    staleTime: 5 * 60_000,
    gcTime: 8 * 60_000,
  });
}

export function VehicleCatalogWorkspace({ spec, preset }: { spec: PageSpec; preset: Preset }) {
  const platform = preset === 'PLATFORM';
  const [scope, setScope] = useState<CatalogScope>(platform ? 'REVIEW' : 'VERIFIED');
  const [status, setStatus] = useState<CatalogStatus | 'ALL'>(platform ? 'SUBMITTED' : 'ALL');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<TablePageSize>(25);
  const [openId, setOpenId] = useState<string | null>(null);
  const [editor, setEditor] = useState<{ entry: CatalogEntry | null } | null>(null);
  const debounced = useDebouncedValue(search.trim(), 300);
  const statusFilter = scope === 'VERIFIED' || status === 'ALL' ? null : status;

  const list = useQuery({
    queryKey: ['vehicle-catalog', preset, scope, statusFilter, debounced, page, pageSize],
    queryFn: () =>
      fetchCatalogPage({ scope, status: statusFilter, search: debounced, page, pageSize }),
    placeholderData: keepPreviousData,
    staleTime: 60_000,
  });
  const records = list.data?.records ?? [];
  const covers = records.flatMap((row) => (row.cover_image_id ? [row.cover_image_id] : []));
  const coverUrls = useImageUrls(covers);

  const counts = list.data?.counts ?? {};
  const metrics: Metric[] | null =
    platform && scope === 'REVIEW'
      ? [
          {
            label: 'Waiting for review',
            value: String(counts.SUBMITTED ?? 0),
            icon: ClipboardCheck,
          },
          { label: 'Verified', value: String(counts.APPROVED ?? 0), icon: BadgeCheck },
          {
            label: 'Changes requested',
            value: String(counts.CHANGES_REQUESTED ?? 0),
            icon: CarFront,
          },
          { label: 'Rejected', value: String(counts.REJECTED ?? 0), icon: X },
        ]
      : null;

  const tabs: Array<{ value: CatalogScope; label: string }> = platform
    ? [
        { value: 'REVIEW', label: 'Review queue' },
        { value: 'VERIFIED', label: 'Verified catalog' },
      ]
    : [
        { value: 'VERIFIED', label: 'Verified catalog' },
        { value: 'MINE', label: 'My submissions' },
      ];

  return (
    <div className="mx-auto w-full space-y-5">
      <PageHeader
        spec={{ ...spec, primaryAction: undefined }}
        actions={
          <Button onClick={() => setEditor({ entry: null })}>
            <Plus className="size-4" /> {platform ? 'Add vehicle' : 'Submit a vehicle'}
          </Button>
        }
      />
      {metrics ? <KpiGrid metrics={metrics} /> : null}
      {!platform ? (
        <Alert>
          <AlertDescription>
            Vehicles here are checked by the platform team. Add one to your models to use it in
            leads, stock and quotations; your prices stay your own. Submit a vehicle that is
            missing, and once verified you can keep it private or list it for every dealership.
          </AlertDescription>
        </Alert>
      ) : null}
      <Card className="shadow-none">
        <CardHeader className="space-y-3 border-b">
          <Tabs
            value={scope}
            onValueChange={(value) => {
              setScope(value as CatalogScope);
              setStatus(value === 'REVIEW' ? 'SUBMITTED' : 'ALL');
              setPage(1);
            }}
          >
            <TabsList>
              {tabs.map((tab) => (
                <TabsTrigger key={tab.value} value={tab.value}>
                  {tab.label}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
          <div className="flex flex-wrap items-center gap-3">
            <div className="relative min-w-56 flex-1">
              <Search className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                className="pl-9"
                value={search}
                maxLength={100}
                onChange={(event) => {
                  setSearch(event.target.value);
                  setPage(1);
                }}
                placeholder="Search brand or model"
              />
            </div>
            {scope !== 'VERIFIED' ? (
              <Select
                value={status}
                onValueChange={(value) => {
                  setStatus(value as CatalogStatus | 'ALL');
                  setPage(1);
                }}
              >
                <SelectTrigger className="w-52 [&>span]:truncate" aria-label="Status">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="ALL">All statuses</SelectItem>
                  {(Object.keys(statusLabel) as CatalogStatus[]).map((value) => (
                    <SelectItem key={value} value={value}>
                      {statusLabel[value]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : null}
          </div>
        </CardHeader>
        <CardContent className="p-0">
          {list.isPending ? (
            <div className="space-y-2 p-4">
              {[0, 1, 2, 3, 4].map((index) => (
                <Skeleton key={index} className="h-12" />
              ))}
            </div>
          ) : list.isError ? (
            <ErrorState
              title="The vehicle catalog could not be loaded"
              reference="GDM-VEHICLE-CATALOG"
              onRetry={() => void list.refetch()}
              retrying={list.isFetching}
            />
          ) : records.length === 0 ? (
            <EmptyState
              bare
              icon={CarFront}
              title={debounced ? 'No vehicle matches this search' : 'No vehicles here yet'}
              description={
                scope === 'MINE'
                  ? 'Submit a vehicle with its variants, specifications, colours and photos.'
                  : scope === 'REVIEW'
                    ? 'Nothing is waiting with this status.'
                    : 'Verified vehicles appear here once approved.'
              }
            />
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="w-20">Photo</TableHead>
                  <TableHead>Vehicle</TableHead>
                  <TableHead>Body type</TableHead>
                  <TableHead className="text-right">Variants</TableHead>
                  <TableHead className="text-right">Colours</TableHead>
                  <TableHead>Status</TableHead>
                  {scope !== 'VERIFIED' || platform ? <TableHead>Listing</TableHead> : null}
                  {platform ? <TableHead>Submitted by</TableHead> : null}
                  <TableHead className="text-right">Action</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {records.map((row) => (
                  <CatalogTableRow
                    key={row.id}
                    row={row}
                    platform={platform}
                    showListing={scope !== 'VERIFIED' || platform}
                    coverUrl={row.cover_image_id ? coverUrls.data?.[row.cover_image_id] : undefined}
                    onOpen={() => setOpenId(row.id)}
                  />
                ))}
              </TableBody>
            </Table>
          )}
          {list.data && list.data.total > 0 ? (
            <TablePagination
              className="border-t px-4 py-3"
              page={page}
              pageSize={pageSize}
              total={list.data.total}
              onPageChange={setPage}
              onPageSizeChange={(size) => {
                setPageSize(size);
                setPage(1);
              }}
            />
          ) : null}
        </CardContent>
      </Card>
      {openId ? (
        <CatalogEntrySheet
          id={openId}
          platform={platform}
          onClose={() => setOpenId(null)}
          onEdit={(entry) => setEditor({ entry })}
        />
      ) : null}
      {editor ? (
        <CatalogEditorDialog
          entry={editor.entry}
          platform={platform}
          onClose={() => setEditor(null)}
          onSaved={(entry) => {
            setEditor(null);
            setOpenId(entry.id);
            if (!platform && editor.entry === null) setScope('MINE');
          }}
        />
      ) : null}
    </div>
  );
}

function CatalogTableRow({
  row,
  platform,
  showListing,
  coverUrl,
  onOpen,
}: {
  row: CatalogRow;
  platform: boolean;
  showListing: boolean;
  coverUrl?: string;
  onOpen: () => void;
}) {
  return (
    <TableRow className="cursor-pointer" onClick={onOpen}>
      <TableCell>
        <div className="flex h-10 w-16 items-center justify-center overflow-hidden rounded border bg-muted">
          {coverUrl ? (
            // eslint-disable-next-line @next/next/no-img-element -- short-lived signed link
            <img src={coverUrl} alt="" className="size-full object-cover" />
          ) : (
            <CarFront className="size-4 text-muted-foreground" />
          )}
        </div>
      </TableCell>
      <TableCell>
        <div className="font-medium">{row.model_name}</div>
        <div className="text-xs text-muted-foreground">{row.brand_name}</div>
      </TableCell>
      <TableCell>{row.body_type ?? '—'}</TableCell>
      <TableCell className="text-right tabular-nums">{row.variant_count}</TableCell>
      <TableCell className="text-right tabular-nums">{row.colour_count}</TableCell>
      <TableCell>
        <div className="flex flex-wrap items-center gap-1">
          <CatalogStatusBadge status={row.status} />
          {row.added_to_my_models ? (
            <Badge variant="outline" className="rounded px-2 py-0 text-[11px]">
              In my models
            </Badge>
          ) : null}
        </div>
      </TableCell>
      {showListing ? (
        <TableCell>
          {row.added_by_platform ? 'Platform' : row.visibility === 'PUBLIC' ? 'Public' : 'Private'}
        </TableCell>
      ) : null}
      {platform ? (
        <TableCell className="text-sm">
          {row.added_by_platform ? 'Platform team' : (row.dealership_name ?? '—')}
        </TableCell>
      ) : null}
      <TableCell className="text-right">
        <Button
          size="sm"
          variant="outline"
          onClick={(event) => {
            event.stopPropagation();
            onOpen();
          }}
        >
          Open
        </Button>
      </TableCell>
    </TableRow>
  );
}

function CatalogEntrySheet({
  id,
  platform,
  onClose,
  onEdit,
}: {
  id: string;
  platform: boolean;
  onClose: () => void;
  onEdit: (entry: CatalogEntry) => void;
}) {
  const queryClient = useQueryClient();
  const entry = useQuery({
    queryKey: ['vehicle-catalog-entry', id],
    queryFn: () => fetchCatalogEntry(id),
    staleTime: 30_000,
  });
  const imageIds = entry.data?.images.map((image) => image.id) ?? [];
  const urls = useImageUrls(imageIds);
  const fileInput = useRef<HTMLInputElement>(null);
  const [review, setReview] = useState<'REQUEST_CHANGES' | 'REJECT' | null>(null);
  const [note, setNote] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);

  const refresh = (next?: CatalogEntry) => {
    if (next) queryClient.setQueryData(['vehicle-catalog-entry', id], next);
    else void queryClient.invalidateQueries({ queryKey: ['vehicle-catalog-entry', id] });
    void queryClient.invalidateQueries({ queryKey: ['vehicle-catalog'] });
  };
  const failed = (error: unknown) =>
    toast.add({ type: 'error', title: 'Not saved', description: catalogErrorMessage(error) });

  const action = useMutation({
    meta: { toast: false },
    mutationFn: async (run: () => Promise<CatalogEntry>) => run(),
    onSuccess: (next) => refresh(next),
    onError: failed,
  });
  const reviewMutation = useMutation({
    meta: { toast: false },
    mutationFn: (decision: 'APPROVE' | 'REQUEST_CHANGES' | 'REJECT') =>
      reviewCatalogEntry(entry.data as CatalogEntry, decision, note),
    onSuccess: (next, decision) => {
      refresh(next);
      setReview(null);
      setNote('');
      toast.add({
        type: 'success',
        title:
          decision === 'APPROVE'
            ? 'Vehicle verified'
            : decision === 'REJECT'
              ? 'Vehicle rejected'
              : 'Changes requested',
        description:
          decision === 'APPROVE'
            ? 'The dealership has it in its models now and can choose to list it publicly.'
            : 'The dealership has been notified with your note.',
      });
    },
    onError: failed,
  });
  const adopt = useMutation({
    meta: { toast: false },
    mutationFn: () => addCatalogEntryToMyModels(id),
    onSuccess: () => {
      refresh();
      void queryClient.invalidateQueries({ queryKey: ['master-data'] });
      void queryClient.invalidateQueries({ queryKey: ['inventory-variant-options'] });
      void queryClient.invalidateQueries({ queryKey: ['vehicle-colour-options'] });
      toast.add({
        type: 'success',
        title: 'Added to your models',
        description: 'Set your own prices for each variant in CRM Configuration.',
      });
    },
    onError: failed,
  });
  const upload = useMutation({
    meta: { toast: false },
    mutationFn: async (files: File[]) => {
      for (const file of files) await uploadCatalogImage(id, file);
    },
    onSuccess: () => {
      refresh();
      void queryClient.invalidateQueries({ queryKey: ['vehicle-catalog-images'] });
    },
    onError: (error) => {
      refresh();
      failed(error);
    },
  });
  const removeImage = useMutation({
    meta: { toast: false },
    mutationFn: removeCatalogImage,
    onSuccess: () => refresh(),
    onError: failed,
  });
  const remove = useMutation({
    meta: { toast: false },
    mutationFn: () => deleteCatalogEntry(entry.data as CatalogEntry),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['vehicle-catalog'] });
      onClose();
    },
    onError: failed,
  });

  const data = entry.data;
  const busy =
    action.isPending ||
    reviewMutation.isPending ||
    adopt.isPending ||
    upload.isPending ||
    remove.isPending;

  return (
    <Sheet open onOpenChange={(open) => (!open ? onClose() : undefined)}>
      <SheetContent className="w-full sm:max-w-2xl">
        <SheetHeader>
          <SheetTitle>{data ? `${data.brand_name} ${data.model_name}` : 'Vehicle'}</SheetTitle>
          <SheetDescription>
            {data ? (
              <span className="flex flex-wrap items-center gap-2">
                <CatalogStatusBadge status={data.status} />
                {data.body_type ? <span>{data.body_type}</span> : null}
                {platform && !data.added_by_platform && data.dealership_name ? (
                  <span>Submitted by {data.dealership_name}</span>
                ) : null}
              </span>
            ) : (
              'Loading'
            )}
          </SheetDescription>
        </SheetHeader>
        {entry.isPending ? (
          <div className="space-y-3 p-4">
            <Skeleton className="h-40" />
            <Skeleton className="h-24" />
          </div>
        ) : entry.isError || !data ? (
          <ErrorState
            title="This vehicle could not be loaded"
            reference="GDM-VEHICLE-CATALOG-ENTRY"
            onRetry={() => void entry.refetch()}
            retrying={entry.isFetching}
          />
        ) : (
          <ScrollArea className="h-[calc(100vh-9rem)]">
            <div className="space-y-5 p-4">
              {data.review_note && data.status !== 'APPROVED' ? (
                <Alert>
                  <AlertDescription>
                    <span className="font-medium">Review note:</span> {data.review_note}
                  </AlertDescription>
                </Alert>
              ) : null}
              {data.status === 'SUBMITTED' && !platform ? (
                <Alert>
                  <AlertDescription>
                    Waiting for the platform team. Dealerships that already added it keep the last
                    verified details until this is approved.
                  </AlertDescription>
                </Alert>
              ) : null}

              <section className="space-y-2">
                <div className="flex items-center justify-between">
                  <h3 className="text-sm font-semibold">Photos</h3>
                  {data.can_edit ? (
                    <>
                      <input
                        ref={fileInput}
                        type="file"
                        accept={catalogImageMimeTypes.join(',')}
                        multiple
                        hidden
                        onChange={(event) => {
                          const files = Array.from(event.target.files ?? []);
                          event.target.value = '';
                          if (files.length) upload.mutate(files.slice(0, 12 - data.images.length));
                        }}
                      />
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busy || data.images.length >= 12}
                        onClick={() => fileInput.current?.click()}
                      >
                        <ImagePlus className="size-4" />
                        {upload.isPending ? 'Uploading…' : 'Add photos'}
                      </Button>
                    </>
                  ) : null}
                </div>
                {data.images.length === 0 ? (
                  <p className="text-sm text-muted-foreground">No photos yet.</p>
                ) : (
                  <div className="grid grid-cols-3 gap-2">
                    {data.images.map((image) => (
                      <div
                        key={image.id}
                        className="group relative aspect-video overflow-hidden rounded border bg-muted"
                      >
                        {urls.data?.[image.id] ? (
                          // eslint-disable-next-line @next/next/no-img-element -- short-lived signed link
                          <img
                            src={urls.data[image.id]}
                            alt=""
                            className="size-full object-cover"
                          />
                        ) : (
                          <Skeleton className="size-full" />
                        )}
                        {data.can_edit ? (
                          <Button
                            size="icon"
                            variant="secondary"
                            className="absolute right-1 top-1 size-7"
                            aria-label="Remove photo"
                            disabled={busy}
                            onClick={() => removeImage.mutate(image.id)}
                          >
                            <Trash2 className="size-3.5" />
                          </Button>
                        ) : null}
                      </div>
                    ))}
                  </div>
                )}
              </section>

              {data.description ? (
                <section className="space-y-1">
                  <h3 className="text-sm font-semibold">Description</h3>
                  <p className="whitespace-pre-line text-sm text-muted-foreground">
                    {data.description}
                  </p>
                </section>
              ) : null}

              <section className="space-y-2">
                <h3 className="text-sm font-semibold">Colours</h3>
                {data.colours.length === 0 ? (
                  <p className="text-sm text-muted-foreground">No colours listed.</p>
                ) : (
                  <div className="flex flex-wrap gap-2">
                    {data.colours.map((colour) => (
                      <Badge key={colour.id} variant="outline" className="gap-1.5">
                        {colour.hex ? (
                          <span
                            className="size-3 rounded-full border"
                            style={{ backgroundColor: colour.hex }}
                          />
                        ) : null}
                        {colour.name}
                      </Badge>
                    ))}
                  </div>
                )}
              </section>

              <section className="space-y-2">
                <h3 className="text-sm font-semibold">Variants and specifications</h3>
                {data.variants.map((variant) => (
                  <Card key={variant.id} className="shadow-none">
                    <CardContent className="space-y-2 p-3">
                      <div className="font-medium">{variant.name}</div>
                      <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm">
                        {Object.entries(variant.specifications).map(([key, value]) => (
                          <div key={key} className="flex justify-between gap-2 border-b py-1">
                            <dt className="capitalize text-muted-foreground">
                              {key.replaceAll('_', ' ')}
                            </dt>
                            <dd className="text-right">
                              {value === 'NOT_AVAILABLE' ? 'Not available' : String(value ?? '')}
                            </dd>
                          </div>
                        ))}
                      </dl>
                    </CardContent>
                  </Card>
                ))}
              </section>

              <div className="flex flex-wrap gap-2 border-t pt-4">
                {data.can_add_to_my_models ? (
                  <Button disabled={busy} onClick={() => adopt.mutate()}>
                    <Plus className="size-4" /> Add to my models
                  </Button>
                ) : null}
                {data.my_model_id && !platform ? (
                  <Badge variant="outline" className="h-9 px-3">
                    In your models
                  </Badge>
                ) : null}
                {data.can_edit ? (
                  <Button variant="outline" disabled={busy} onClick={() => onEdit(data)}>
                    Edit
                  </Button>
                ) : null}
                {data.can_submit ? (
                  <Button
                    disabled={busy}
                    onClick={() => action.mutate(() => submitCatalogEntry(data))}
                  >
                    <Send className="size-4" /> Send for review
                  </Button>
                ) : null}
                {data.can_review ? (
                  <>
                    <Button disabled={busy} onClick={() => reviewMutation.mutate('APPROVE')}>
                      <BadgeCheck className="size-4" /> Approve and verify
                    </Button>
                    <Button
                      variant="outline"
                      disabled={busy}
                      onClick={() => setReview('REQUEST_CHANGES')}
                    >
                      Request changes
                    </Button>
                    <Button variant="outline" disabled={busy} onClick={() => setReview('REJECT')}>
                      Reject
                    </Button>
                  </>
                ) : null}
                {data.can_set_visibility ? (
                  <Button
                    variant="outline"
                    disabled={busy}
                    onClick={() =>
                      action.mutate(() =>
                        setCatalogVisibility(
                          data,
                          data.visibility === 'PUBLIC' ? 'PRIVATE' : 'PUBLIC',
                        ),
                      )
                    }
                  >
                    {data.visibility === 'PUBLIC' ? (
                      <>
                        <EyeOff className="size-4" /> Make private
                      </>
                    ) : (
                      <>
                        <Eye className="size-4" /> List for all dealerships
                      </>
                    )}
                  </Button>
                ) : null}
                {data.can_delete ? (
                  <Button
                    variant="ghost"
                    className="text-destructive"
                    disabled={busy}
                    onClick={() => setConfirmDelete(true)}
                  >
                    <Trash2 className="size-4" /> Delete
                  </Button>
                ) : null}
              </div>
              {data.can_set_visibility ? (
                <p className="text-xs text-muted-foreground">
                  {data.visibility === 'PUBLIC'
                    ? 'Listed for every dealership as a verified vehicle. Your dealership name is not shown.'
                    : 'Private: only your dealership sees it.'}
                </p>
              ) : null}
            </div>
          </ScrollArea>
        )}
      </SheetContent>

      <Dialog open={review !== null} onOpenChange={(open) => (!open ? setReview(null) : undefined)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{review === 'REJECT' ? 'Reject vehicle' : 'Request changes'}</DialogTitle>
            <DialogDescription>The dealership sees this note.</DialogDescription>
          </DialogHeader>
          <Textarea
            value={note}
            maxLength={1000}
            onChange={(event) => setNote(event.target.value)}
            placeholder="What needs fixing, e.g. power figure is missing its unit"
          />
          <DialogFooter>
            <Button variant="outline" onClick={() => setReview(null)}>
              Cancel
            </Button>
            <Button
              variant={review === 'REJECT' ? 'destructive' : 'default'}
              disabled={note.trim().length < 5 || reviewMutation.isPending}
              onClick={() => review && reviewMutation.mutate(review)}
            >
              {review === 'REJECT' ? 'Reject' : 'Send back'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={confirmDelete} onOpenChange={setConfirmDelete}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete this vehicle?</DialogTitle>
            <DialogDescription>
              It disappears from the catalog. Dealerships that already added it keep their copy.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmDelete(false)}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              disabled={remove.isPending}
              onClick={() => {
                setConfirmDelete(false);
                remove.mutate();
              }}
            >
              Delete
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Sheet>
  );
}

function CatalogEditorDialog({
  entry,
  platform,
  onClose,
  onSaved,
}: {
  entry: CatalogEntry | null;
  platform: boolean;
  onClose: () => void;
  onSaved: (entry: CatalogEntry) => void;
}) {
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState<CatalogDraft>(() => (entry ? draftFrom(entry) : blankDraft()));
  const [openVariant, setOpenVariant] = useState(0);
  const [error, setError] = useState('');
  const update = (patch: Partial<CatalogDraft>) =>
    setDraft((current) => ({ ...current, ...patch }));

  const save = useMutation({
    meta: { toast: false },
    mutationFn: () => {
      for (const [index, variant] of draft.variants.entries()) {
        if (!variant.name.trim()) throw new Error(`Variant ${index + 1} needs a name.`);
        const parsed = vehicleSpecificationsSchema.safeParse(variant.specifications);
        if (!parsed.success) {
          setOpenVariant(index);
          throw new Error(
            `${variant.name}: ${parsed.error.issues[0]?.message ?? 'check specifications'}`,
          );
        }
      }
      return saveCatalogEntry(entry?.id ?? null, entry?.version ?? null, {
        ...draft,
        colours: draft.colours.filter((colour) => colour.name.trim()),
      });
    },
    onSuccess: (saved) => {
      queryClient.setQueryData(['vehicle-catalog-entry', saved.id], saved);
      void queryClient.invalidateQueries({ queryKey: ['vehicle-catalog'] });
      toast.add({
        type: 'success',
        title: 'Vehicle saved',
        description: platform
          ? 'It is verified and listed for every dealership.'
          : saved.status === 'SUBMITTED'
            ? 'Your changes were sent for review.'
            : 'Add photos, then send it for review.',
      });
      onSaved(saved);
    },
    onError: (failure) =>
      setError(
        failure instanceof Error && !('code' in failure)
          ? failure.message
          : catalogErrorMessage(failure),
      ),
  });

  return (
    <Dialog open onOpenChange={(open) => (!open ? onClose() : undefined)}>
      <DialogContent className="max-h-[90vh] max-w-3xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>
            {entry ? 'Edit vehicle' : platform ? 'Add vehicle' : 'Submit a vehicle'}
          </DialogTitle>
          <DialogDescription>
            {platform
              ? 'Vehicles you add are verified straight away and listed for every dealership.'
              : entry?.status === 'APPROVED'
                ? 'Saving sends your changes for review again.'
                : 'Save, add photos, then send it for review. The platform team verifies it.'}
          </DialogDescription>
        </DialogHeader>
        <form
          className="space-y-5"
          onSubmit={(event) => {
            event.preventDefault();
            setError('');
            save.mutate();
          }}
        >
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor="catalog-brand">Brand *</Label>
              <Input
                id="catalog-brand"
                required
                maxLength={80}
                value={draft.brand_name}
                onChange={(event) => update({ brand_name: event.target.value })}
                placeholder="e.g. Honda"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="catalog-model">Model *</Label>
              <Input
                id="catalog-model"
                required
                maxLength={80}
                value={draft.model_name}
                onChange={(event) => update({ model_name: event.target.value })}
                placeholder="e.g. Elevate"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="catalog-body">Body type</Label>
              <Input
                id="catalog-body"
                maxLength={40}
                value={draft.body_type}
                onChange={(event) => update({ body_type: event.target.value })}
                placeholder="SUV, Sedan, Hatchback…"
              />
            </div>
            <div className="space-y-1 sm:col-span-2">
              <Label htmlFor="catalog-description">Description</Label>
              <Textarea
                id="catalog-description"
                maxLength={2000}
                value={draft.description}
                onChange={(event) => update({ description: event.target.value })}
              />
            </div>
          </div>

          <section className="space-y-2">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold">Variants *</h3>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={draft.variants.length >= 60}
                onClick={() => {
                  update({
                    variants: [...draft.variants, { name: '', specifications: blankSpecs() }],
                  });
                  setOpenVariant(draft.variants.length);
                }}
              >
                <Plus className="size-4" /> Add variant
              </Button>
            </div>
            {draft.variants.map((variant, index) => (
              <Card key={variant.id ?? `new-${index}`} className="shadow-none">
                <CardContent className="space-y-3 p-3">
                  <div className="flex items-center gap-2">
                    <Input
                      aria-label={`Variant ${index + 1} name`}
                      required
                      maxLength={80}
                      value={variant.name}
                      placeholder="Variant name, e.g. ZX CVT"
                      onChange={(event) =>
                        update({
                          variants: draft.variants.map((item, i) =>
                            i === index ? { ...item, name: event.target.value } : item,
                          ),
                        })
                      }
                    />
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => setOpenVariant(openVariant === index ? -1 : index)}
                    >
                      {openVariant === index ? 'Hide specs' : 'Specifications'}
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      aria-label="Remove variant"
                      disabled={draft.variants.length <= 1}
                      onClick={() =>
                        update({ variants: draft.variants.filter((_, i) => i !== index) })
                      }
                    >
                      <Trash2 className="size-4" />
                    </Button>
                  </div>
                  {openVariant === index ? (
                    <VehicleSpecificationsEditor
                      value={variant.specifications}
                      onChange={(specifications) =>
                        update({
                          variants: draft.variants.map((item, i) =>
                            i === index ? { ...item, specifications } : item,
                          ),
                        })
                      }
                    />
                  ) : null}
                </CardContent>
              </Card>
            ))}
          </section>

          <section className="space-y-2">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold">Colours</h3>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={draft.colours.length >= 40}
                onClick={() =>
                  update({ colours: [...draft.colours, { name: '', hex: '#ffffff' }] })
                }
              >
                <Plus className="size-4" /> Add colour
              </Button>
            </div>
            {draft.colours.map((colour, index) => (
              <div key={index} className="flex items-center gap-2">
                <Input
                  type="color"
                  aria-label="Colour swatch"
                  className="h-9 w-14 p-1"
                  value={colour.hex || '#ffffff'}
                  onChange={(event) =>
                    update({
                      colours: draft.colours.map((item, i) =>
                        i === index ? { ...item, hex: event.target.value } : item,
                      ),
                    })
                  }
                />
                <Input
                  aria-label="Colour name"
                  maxLength={80}
                  value={colour.name}
                  placeholder="e.g. Platinum White Pearl"
                  onChange={(event) =>
                    update({
                      colours: draft.colours.map((item, i) =>
                        i === index ? { ...item, name: event.target.value } : item,
                      ),
                    })
                  }
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label="Remove colour"
                  onClick={() => update({ colours: draft.colours.filter((_, i) => i !== index) })}
                >
                  <Trash2 className="size-4" />
                </Button>
              </div>
            ))}
          </section>

          {!entry ? (
            <p className="text-xs text-muted-foreground">Photos can be added once it is saved.</p>
          ) : null}
          {error ? (
            <p className="text-sm text-destructive" role="alert">
              {error}
            </p>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={save.isPending}>
              {save.isPending ? 'Saving…' : 'Save'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
