'use client';

import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Camera, CheckCircle2, ClipboardCheck, ShieldAlert } from 'lucide-react';
import { useState } from 'react';
import { useWorkspaceSession } from '@/components/providers/workspace-session-provider';
import { CatalogThumbnail } from '@/components/shared/catalog-thumbnail';
import { FormDialog, FormDialogField, FormDialogSection } from '@/components/shared/form-dialog';
import { KpiGrid } from '@/components/shared/kpi-grid';
import { ErrorState } from '@/components/shared/page-states';
import { TablePagination } from '@/components/shared/table-pagination';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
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
import {
  imageUploadMessage,
  resolveEntityImageUrl,
  uploadPrivateImage,
  useCatalogCoverUrls,
  useObjectImageUrls,
} from '@/lib/media-urls';
import { cn } from '@/lib/utils';
import { fallbackVehicleImage } from '@/lib/vehicle-image';
import type { InventoryBranch } from './inventory-api';
import {
  arrivalChecklist,
  arrivalErrorText,
  completeArrivalCheck,
  fetchArrivalChecks,
  type ArrivalItem,
  type ArrivalRow,
  type ArrivalView,
} from './inventory-arrival-api';

const viewLabels: Record<ArrivalView, string> = {
  PENDING: 'To check',
  DAMAGED: 'Damaged',
  PASSED: 'Passed',
  ALL: 'All',
};
const sourceLabels: Record<string, string> = {
  INTAKE: 'Intake',
  ORDER: 'Stock order',
  TRANSFER: 'Transfer',
  MANUAL: 'Manual',
};

/** Vehicle Inventory → Arrival checks: go over each arriving car; damage puts it on hold. */
export function InventoryArrivalChecks({
  queryScope,
  branches,
  canCheck,
}: {
  queryScope: readonly unknown[];
  branches: InventoryBranch[];
  canCheck: boolean;
}) {
  const client = useQueryClient();
  const [view, setView] = useState<ArrivalView>('PENDING');
  const [branchId, setBranchId] = useState('');
  const [searchText, setSearchText] = useState('');
  const search = useDebouncedValue(searchText, 300);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [checking, setChecking] = useState<ArrivalRow | null>(null);
  const [viewing, setViewing] = useState<ArrivalRow | null>(null);
  const query = useQuery({
    queryKey: ['inventory-arrival-checks', ...queryScope, view, branchId, search, page, pageSize],
    queryFn: ({ signal }) => fetchArrivalChecks({ view, branchId, search, page, pageSize }, signal),
    placeholderData: keepPreviousData,
  });
  const covers = useCatalogCoverUrls(
    (query.data?.rows ?? []).map((row) => row.cover_image_id),
  ).data;
  const photos = useObjectImageUrls(
    (query.data?.rows ?? []).map((row) => row.photo_object_file_id),
  ).data;
  if (query.isPending) return <Skeleton className="h-96 rounded-xl" />;
  if (query.isError || !query.data)
    return (
      <ErrorState
        title="Arrival checks could not be loaded"
        reference="GDM-INVENTORY-ARRIVALS"
        onRetry={() => void query.refetch()}
      />
    );
  const data = query.data;
  const refresh = () => {
    void client.invalidateQueries({ queryKey: ['inventory-arrival-checks'] });
    void client.invalidateQueries({ queryKey: ['inventory-page'] });
    void client.invalidateQueries({ queryKey: ['inventory-dashboard'] });
  };
  return (
    <div className="space-y-5">
      <KpiGrid
        metrics={[
          {
            label: 'To check',
            value: String(data.counts.PENDING),
            helper: 'Arrived, not checked yet',
            icon: ClipboardCheck,
            tone: data.counts.PENDING
              ? 'bg-amber-50 text-amber-700'
              : 'bg-slate-100 text-slate-600',
          },
          {
            label: 'Damaged',
            value: String(data.counts.DAMAGED),
            helper: 'Put on hold on arrival',
            icon: ShieldAlert,
            tone: 'bg-rose-50 text-rose-700',
          },
          {
            label: 'Passed',
            value: String(data.counts.PASSED),
            helper: 'Checked and fine',
            icon: CheckCircle2,
            tone: 'bg-emerald-50 text-emerald-700',
          },
          {
            label: 'Photos needed',
            value: String(data.rows.filter((row) => row.damaged_items > 0).length),
            helper: 'Damaged cars on this page',
            icon: Camera,
            tone: 'bg-violet-50 text-violet-700',
          },
        ]}
      />
      <Card className="sales-consultant-list-card border-slate-200/90 shadow-none">
        <CardContent className="p-4">
          <div className="grid grid-cols-1 items-end gap-2.5 sm:grid-cols-[1.6fr_1fr_1fr_auto]">
            <label className="grid min-w-0 gap-1 text-[10px] font-medium text-label">
              Search
              <Input
                className="h-8 bg-white text-[10px]"
                placeholder="VIN or model"
                value={searchText}
                onChange={(event) => {
                  setSearchText(event.target.value);
                  setPage(1);
                }}
              />
            </label>
            <label className="grid min-w-0 gap-1 text-[10px] font-medium text-label">
              Status
              <Select
                value={view}
                onValueChange={(next) => {
                  setView(next as ArrivalView);
                  setPage(1);
                }}
              >
                <SelectTrigger className="h-8 w-full" aria-label="Status">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {(['PENDING', 'DAMAGED', 'PASSED', 'ALL'] as const).map((key) => (
                    <SelectItem key={key} value={key}>
                      {viewLabels[key]} ({data.counts[key]})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
            <label className="grid min-w-0 gap-1 text-[10px] font-medium text-label">
              Branch
              <Select
                value={branchId || 'all'}
                onValueChange={(value) => {
                  setBranchId(value === 'all' ? '' : value);
                  setPage(1);
                }}
              >
                <SelectTrigger className="h-8 w-full" aria-label="Branch">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All my branches</SelectItem>
                  {branches.map((branch) => (
                    <SelectItem key={branch.id} value={branch.id}>
                      {branch.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
            <Button
              variant="ghost"
              size="sm"
              className="h-8"
              disabled={!searchText && !branchId}
              onClick={() => {
                setSearchText('');
                setBranchId('');
              }}
            >
              Clear
            </Button>
          </div>
        </CardContent>
      </Card>
      <Card className="sales-consultant-list-card overflow-hidden border-slate-200/90 shadow-none">
        <CardContent className="p-0">
          {data.rows.length === 0 ? (
            <div className="m-4 rounded-md border border-dashed p-10 text-center text-sm text-muted-foreground">
              {view === 'PENDING'
                ? 'Every arrived car is checked. New cars from intake, orders and transfers show up here.'
                : 'No cars here.'}
            </div>
          ) : (
            <div className={cn('overflow-x-auto', query.isFetching && 'opacity-70')}>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="uppercase">Car</TableHead>
                    <TableHead className="uppercase">Branch</TableHead>
                    <TableHead className="uppercase">Arrived by</TableHead>
                    <TableHead className="uppercase">Result</TableHead>
                    <TableHead />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data.rows.map((row) => (
                    <TableRow key={row.id}>
                      <TableCell>
                        <div className="flex items-center gap-2.5">
                          <CatalogThumbnail
                            src={resolveEntityImageUrl({
                              objectFileId: row.photo_object_file_id,
                              coverImageId: row.cover_image_id,
                              objectUrls: photos,
                              coverUrls: covers,
                              fallback: fallbackVehicleImage(row.vehicle),
                            })}
                            alt={row.vehicle}
                            size="sm"
                          />
                          <div>
                            <p className="font-medium text-heading">{row.vehicle}</p>
                            <p className="text-xs text-muted-foreground">
                              {row.vin}
                              {row.color ? ` · ${row.color}` : ''}
                            </p>
                          </div>
                        </div>
                      </TableCell>
                      <TableCell className="text-sm">{row.branch_name}</TableCell>
                      <TableCell className="text-xs">
                        <span className="block">{sourceLabels[row.source] ?? row.source}</span>
                        <span className="text-muted-foreground">
                          {new Date(row.created_at).toLocaleDateString('en-IN', {
                            day: '2-digit',
                            month: 'short',
                          })}
                        </span>
                      </TableCell>
                      <TableCell>
                        {row.status === 'PENDING' ? (
                          <Badge variant="warning">To check</Badge>
                        ) : row.status === 'DAMAGED' ? (
                          <div className="text-xs">
                            <Badge variant="destructive">Damaged · on hold</Badge>
                            <span className="mt-0.5 block text-muted-foreground">
                              {row.damaged_items} item(s) · {row.inspected_by_name ?? '—'}
                            </span>
                          </div>
                        ) : (
                          <div className="text-xs">
                            <Badge variant="success">Passed</Badge>
                            <span className="mt-0.5 block text-muted-foreground">
                              {row.inspected_by_name ?? '—'}
                            </span>
                          </div>
                        )}
                      </TableCell>
                      <TableCell className="text-right">
                        {row.status === 'PENDING' && canCheck ? (
                          <Button size="sm" onClick={() => setChecking(row)}>
                            Check car
                          </Button>
                        ) : row.status !== 'PENDING' ? (
                          <Button size="sm" variant="outline" onClick={() => setViewing(row)}>
                            Open
                          </Button>
                        ) : null}
                      </TableCell>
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
            hasNextPage={page * pageSize < data.total}
            onPageChange={setPage}
            onPageSizeChange={(size) => {
              setPageSize(size);
              setPage(1);
            }}
          />
        </CardContent>
      </Card>
      {checking ? (
        <ArrivalCheckDialog
          row={checking}
          onClose={() => setChecking(null)}
          onDone={() => {
            setChecking(null);
            refresh();
          }}
        />
      ) : null}
      {viewing ? <ArrivalResultDialog row={viewing} onClose={() => setViewing(null)} /> : null}
    </div>
  );
}

function ArrivalCheckDialog({
  row,
  onClose,
  onDone,
}: {
  row: ArrivalRow;
  onClose: () => void;
  onDone: () => void;
}) {
  const session = useWorkspaceSession();
  const [items, setItems] = useState<ArrivalItem[]>(() =>
    arrivalChecklist.map((label) => ({ label, ok: true, note: '', photo_object_file_id: null })),
  );
  const [notes, setNotes] = useState('');
  const [uploading, setUploading] = useState<number | null>(null);
  const setItem = (index: number, change: Partial<ArrivalItem>) =>
    setItems((current) =>
      current.map((item, position) => (position === index ? { ...item, ...change } : item)),
    );
  const mutation = useMutation({
    mutationFn: () => completeArrivalCheck({ id: row.id, version: row.version, items, notes }),
    onSuccess: (result) => {
      toast.add({
        type: result.status === 'PASSED' ? 'success' : 'warning',
        title:
          result.status === 'PASSED'
            ? `${row.vehicle} passed the arrival check`
            : `${row.vehicle} put on hold for damage`,
        description:
          result.status === 'PASSED'
            ? 'It is ready to sell.'
            : 'Fix it, then set it back to Available from the car detail.',
      });
      onDone();
    },
  });
  const damaged = items.filter((item) => !item.ok);
  const missingNotes = damaged.some((item) => (item.note ?? '').trim().length < 3);
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={`Arrival check · ${row.vehicle}`}
      description={`${row.vin} · ${row.branch_name}. Go round the car; mark anything wrong as Damaged with a note and a photo.`}
      size="xl"
      submitLabel={
        damaged.length ? `Save · put on hold (${damaged.length} damaged)` : 'Save · all fine'
      }
      pendingLabel="Saving…"
      destructive={damaged.length > 0}
      pending={mutation.isPending}
      submitDisabled={missingNotes || uploading !== null}
      error={mutation.error ? arrivalErrorText(mutation.error) : undefined}
      footerExtra={missingNotes ? 'Add a few words for each damaged item.' : undefined}
      onSubmit={(event) => {
        event.preventDefault();
        mutation.mutate();
      }}
    >
      <FormDialogSection title="Checklist" columns={1}>
        {items.map((item, index) => (
          <div
            key={item.label}
            className={cn(
              'grid gap-2 rounded-lg border bg-white p-2.5 sm:grid-cols-[1.3fr_auto_2fr_auto] sm:items-center',
              !item.ok && 'border-rose-200 bg-rose-50/40',
            )}
          >
            <span className="text-sm font-medium text-heading">{item.label}</span>
            <div className="flex gap-1">
              <Button
                type="button"
                size="sm"
                variant={item.ok ? 'default' : 'outline'}
                onClick={() => setItem(index, { ok: true })}
              >
                OK
              </Button>
              <Button
                type="button"
                size="sm"
                variant={item.ok ? 'outline' : 'destructive'}
                onClick={() => setItem(index, { ok: false })}
              >
                Damaged
              </Button>
            </div>
            {item.ok ? (
              <span className="text-xs text-muted-foreground">Fine</span>
            ) : (
              <Input
                aria-label={`${item.label} damage note`}
                placeholder="What is wrong? e.g. scratch on rear bumper"
                value={item.note ?? ''}
                onChange={(event) => setItem(index, { note: event.target.value })}
              />
            )}
            {item.ok ? (
              <span />
            ) : (
              <label className="inline-flex cursor-pointer items-center gap-1 text-xs text-primary">
                <Camera className="size-3.5" />
                {uploading === index
                  ? 'Uploading…'
                  : item.photo_object_file_id
                    ? 'Photo added'
                    : 'Add photo'}
                <input
                  type="file"
                  accept="image/jpeg,image/png,image/webp"
                  className="sr-only"
                  onChange={async (event) => {
                    const file = event.target.files?.[0];
                    if (!file || !session?.organizationId) return;
                    setUploading(index);
                    try {
                      const id = await uploadPrivateImage({
                        organizationId: session.organizationId,
                        resourceType: 'stock_unit',
                        resourceId: row.stock_unit_id,
                        file,
                      });
                      setItem(index, { photo_object_file_id: id });
                    } catch (error) {
                      toast.add({
                        type: 'warning',
                        title: 'Photo not added',
                        description: `${imageUploadMessage(error)} You can still save the check.`,
                      });
                    } finally {
                      setUploading(null);
                    }
                  }}
                />
              </label>
            )}
          </div>
        ))}
      </FormDialogSection>
      <FormDialogSection title="Notes" columns={1}>
        <FormDialogField label="Anything else" optional>
          <Textarea
            rows={2}
            maxLength={1000}
            value={notes}
            onChange={(event) => setNotes(event.target.value)}
            placeholder="e.g. Delivered by TCI, driver Ramesh; floor mats missing"
          />
        </FormDialogField>
      </FormDialogSection>
    </FormDialog>
  );
}

function ArrivalResultDialog({ row, onClose }: { row: ArrivalRow; onClose: () => void }) {
  const photos = useObjectImageUrls(row.items.map((item) => item.photo_object_file_id)).data;
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={`Arrival check · ${row.vehicle}`}
      description={`${row.vin} · checked by ${row.inspected_by_name ?? '—'}${row.inspected_at ? ` on ${new Date(row.inspected_at).toLocaleString('en-IN')}` : ''}`}
      size="lg"
      submitLabel="Close"
      cancelLabel="Back"
      onSubmit={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      <FormDialogSection title="Checklist" columns={1}>
        {row.items.map((item) => (
          <div
            key={item.label}
            className={cn(
              'flex items-start justify-between gap-3 rounded-lg border bg-white p-2.5 text-sm',
              !item.ok && 'border-rose-200 bg-rose-50/40',
            )}
          >
            <div>
              <p className="font-medium text-heading">{item.label}</p>
              {!item.ok && item.note ? <p className="text-xs text-rose-800">{item.note}</p> : null}
            </div>
            <div className="flex items-center gap-2">
              {item.photo_object_file_id && photos?.[item.photo_object_file_id] ? (
                <a href={photos[item.photo_object_file_id]} target="_blank" rel="noreferrer">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={photos[item.photo_object_file_id]}
                    alt={`${item.label} damage`}
                    className="size-12 rounded object-cover"
                  />
                </a>
              ) : null}
              <Badge variant={item.ok ? 'success' : 'destructive'}>
                {item.ok ? 'OK' : 'Damaged'}
              </Badge>
            </div>
          </div>
        ))}
        {row.notes ? <p className="text-sm text-muted-foreground">{row.notes}</p> : null}
      </FormDialogSection>
    </FormDialog>
  );
}
