'use client';

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ImagePlus, Loader2, Pencil, ToggleLeft, Trash2 } from 'lucide-react';
import { useRef, useState } from 'react';
import { useWorkspaceSession } from '@/components/providers/workspace-session-provider';
import { StatusBadge } from '@/components/shared/status-badge';
import { Button } from '@/components/ui/button';
import { toast } from '@/components/ui/toast';
import { formatCompactCurrency } from '@/lib/format';
import {
  imageUploadMessage,
  resolveEntityImageUrl,
  uploadPrivateImage,
  useCatalogCoverUrls,
  useObjectImageUrls,
} from '@/lib/media-urls';
import { cn } from '@/lib/utils';
import { fallbackVehicleImage } from '@/lib/vehicle-image';
import { setVehicleModelPhoto, type MasterDataRecord } from './master-data-workspace-api';

/** The picture of each row: the dealership's photo, the shared catalogue's, or a sample drawing. */
export function useModelPhotos(rows: MasterDataRecord[]) {
  const objects = useObjectImageUrls(rows.map((row) => row.photo_object_file_id));
  const covers = useCatalogCoverUrls(rows.map((row) => row.cover_image_id));
  return (row: MasterDataRecord) => {
    const src = resolveEntityImageUrl({
      objectFileId: row.photo_object_file_id,
      coverImageId: row.cover_image_id,
      objectUrls: objects.data,
      coverUrls: covers.data,
      fallback: '',
    });
    // A photo still being fetched shows an empty frame, never a sample in its place.
    const waiting =
      !src &&
      ((Boolean(row.photo_object_file_id) && objects.isPending) ||
        (Boolean(row.cover_image_id) && covers.isPending));
    return {
      src: src || (waiting ? null : fallbackVehicleImage(row.model_name ?? row.name)),
      sample: !src && !waiting,
    };
  };
}

export function ModelCards({
  rows,
  busy,
  onEdit,
  onToggle,
}: {
  rows: MasterDataRecord[];
  busy: boolean;
  onEdit: (row: MasterDataRecord) => void;
  onToggle: (row: MasterDataRecord) => void;
}) {
  const photoOf = useModelPhotos(rows);
  if (!rows.length)
    return <p className="py-16 text-center text-sm text-muted-foreground">No models found.</p>;
  return (
    <ul className="grid gap-4 p-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
      {rows.map((row) => (
        <ModelCard
          key={row.id}
          row={row}
          photo={photoOf(row)}
          busy={busy}
          onEdit={onEdit}
          onToggle={onToggle}
        />
      ))}
    </ul>
  );
}

function ModelCard({
  row,
  photo,
  busy,
  onEdit,
  onToggle,
}: {
  row: MasterDataRecord;
  photo: { src: string | null; sample: boolean };
  busy: boolean;
  onEdit: (row: MasterDataRecord) => void;
  onToggle: (row: MasterDataRecord) => void;
}) {
  const session = useWorkspaceSession();
  const client = useQueryClient();
  const input = useRef<HTMLInputElement>(null);
  // A photo that cannot be loaded falls back to the sample drawing, and says so.
  const [failed, setFailed] = useState<string | null>(null);
  const broken = Boolean(photo.src) && failed === photo.src;
  const src = broken ? fallbackVehicleImage(row.model_name ?? row.name) : photo.src;
  const sample = photo.sample || broken;
  const save = useMutation({
    meta: { toast: false },
    mutationFn: async (file: File | null) => {
      const organizationId = session?.organizationId;
      if (!organizationId) throw new Error('ACCESS_NOT_READY');
      await setVehicleModelPhoto(
        row.id,
        file
          ? await uploadPrivateImage({
              organizationId,
              resourceType: 'organization',
              resourceId: organizationId,
              file,
            })
          : null,
      );
    },
    onSuccess: async (_, file) => {
      await client.invalidateQueries({ queryKey: ['master-data'] });
      toast.add({
        type: 'success',
        title: file ? `Photo of ${row.name} saved` : `Photo of ${row.name} removed`,
      });
    },
    onError: (error) =>
      toast.add({
        type: 'error',
        title: 'The photo was not saved',
        description: imageUploadMessage(error),
      }),
  });
  const variants = row.variant_count ?? 0;
  return (
    <li className="flex min-w-0 flex-col overflow-hidden rounded-xl border bg-white">
      <div className="relative aspect-[16/10] bg-slate-50">
        {src ? (
          // A short-lived signed link, so a plain <img>.
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={src}
            onError={() => setFailed(photo.src)}
            alt={sample ? `Sample picture for ${row.name}` : `${row.brand_name} ${row.name}`}
            loading="lazy"
            className={cn(
              'absolute inset-0 size-full object-cover',
              !row.active && 'opacity-50 grayscale',
            )}
          />
        ) : null}
        {sample ? (
          <span className="absolute left-2.5 top-2.5 rounded-md bg-white/90 px-2 py-0.5 text-[11px] font-medium text-heading-soft">
            Sample picture
          </span>
        ) : null}
        <div
          className={cn('absolute bottom-2.5 right-2.5 flex gap-1.5', session?.support && 'hidden')}
        >
          {row.photo_object_file_id ? (
            <Button
              size="icon"
              variant="outline"
              className="size-8 bg-white"
              title="Remove photo"
              aria-label={`Remove the photo of ${row.name}`}
              disabled={save.isPending}
              onClick={() => save.mutate(null)}
            >
              <Trash2 className="size-3.5" />
            </Button>
          ) : null}
          <Button
            size="sm"
            variant="outline"
            className="h-8 gap-1.5 bg-white"
            aria-label={`${row.photo_object_file_id ? 'Change' : 'Add'} the photo of ${row.name}`}
            disabled={save.isPending}
            onClick={() => input.current?.click()}
          >
            {save.isPending ? (
              <Loader2 className="size-3.5 animate-spin" />
            ) : (
              <ImagePlus className="size-3.5" />
            )}
            {save.isPending ? 'Saving…' : row.photo_object_file_id ? 'Change' : 'Add photo'}
          </Button>
          <input
            ref={input}
            type="file"
            accept="image/jpeg,image/png,image/webp"
            className="hidden"
            aria-label={`Photo file for ${row.name}`}
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = '';
              if (file) save.mutate(file);
            }}
          />
        </div>
      </div>
      <div className="flex flex-1 flex-col p-3.5">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <p className="truncate text-sm font-semibold text-heading">{row.name}</p>
            <p className="truncate text-xs text-muted-foreground">{row.brand_name}</p>
          </div>
          <StatusBadge value={row.active ? 'Active' : 'Inactive'} />
        </div>
        <p className="mt-2 text-xs text-heading-soft">
          {variants === 0 ? 'No variants yet' : `${variants} variant${variants === 1 ? '' : 's'}`}
          {row.price_from ? ` · from ${formatCompactCurrency(row.price_from)}` : ''}
        </p>
        <div className="mt-auto flex gap-2 pt-3">
          <Button
            size="sm"
            variant="outline"
            className="flex-1"
            disabled={busy}
            onClick={() => onEdit(row)}
          >
            <Pencil className="mr-1 size-3.5" /> Edit
          </Button>
          <Button
            size="sm"
            variant="outline"
            className="flex-1"
            disabled={busy}
            onClick={() => onToggle(row)}
          >
            <ToggleLeft className="mr-1 size-3.5" /> {row.active ? 'Deactivate' : 'Activate'}
          </Button>
        </div>
      </div>
    </li>
  );
}
