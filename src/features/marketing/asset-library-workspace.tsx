'use client';

import { TablePagination } from '@/components/shared/table-pagination';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Archive, Image as ImageIcon, LoaderCircle, Search, Tag, Upload } from 'lucide-react';
import { useRef, useState } from 'react';
import { PageHeader } from '@/components/shared/page-header';
import { StatusBadge } from '@/components/shared/status-badge';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { toast } from '@/components/ui/toast';
import type { PageSpec } from '@/lib/domain';
import {
  archiveMarketingAsset,
  fetchMarketingAssetLibrary,
  getAiImageUrl,
  marketingAssetLibraryKey,
} from './ai-image-creation-api';
import {
  marketingAssetMimeTypes,
  marketingAssetUploadMessage,
  uploadMarketingAsset,
} from './marketing-asset-upload-api';

function formatSize(bytes: number) {
  return bytes > 1024 * 1024
    ? `${(bytes / 1024 / 1024).toFixed(1)} MB`
    : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export function AssetLibraryWorkspace({ spec }: { spec: PageSpec }) {
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState('');
  const [tag, setTag] = useState('');
  const client = useQueryClient();
  const library = useQuery({
    queryKey: marketingAssetLibraryKey(page, search, tag),
    queryFn: () => fetchMarketingAssetLibrary({ page, pageSize: 25, search, tag }),
    placeholderData: keepPreviousData,
    staleTime: 30_000,
  });
  // Stored objects are private; a preview URL is minted per request and expires.
  const preview = useMutation({
    meta: { toast: false },
    mutationFn: getAiImageUrl,
    onError: () =>
      toast.add({
        type: 'error',
        title: 'Preview is unavailable',
        description: 'The secure preview link could not be created. Try again shortly.',
      }),
  });
  const archive = useMutation({
    meta: { toast: false },
    mutationFn: archiveMarketingAsset,
    onSuccess: () => {
      toast.add({
        type: 'success',
        title: 'Asset archived',
        description: 'The image itself is kept, so campaigns that already used it still render.',
      });
      void client.invalidateQueries({ queryKey: ['marketing-asset-library'] });
    },
    onError: () =>
      toast.add({
        type: 'error',
        title: 'Asset was not archived',
        description: 'Confirm marketing access, then try again.',
      }),
  });

  const fileInput = useRef<HTMLInputElement>(null);
  const upload = useMutation({
    meta: { toast: false },
    mutationFn: uploadMarketingAsset,
    onSuccess: () => {
      toast.add({
        type: 'success',
        title: 'Asset uploaded',
        description: 'It can now be attached when publishing a post.',
      });
      void client.invalidateQueries({ queryKey: ['marketing-asset-library'] });
    },
    onError: (error) =>
      toast.add({
        type: 'error',
        title: 'Upload failed',
        description: marketingAssetUploadMessage(error),
      }),
  });

  if (library.isError)
    return (
      <div className="space-y-5">
        <PageHeader spec={{ ...spec, primaryAction: undefined }} />
        <Alert>
          <AlertTitle>The asset library is unavailable</AlertTitle>
          <AlertDescription>
            Confirm marketing access and deploy the asset library migration.
          </AlertDescription>
        </Alert>
      </div>
    );
  const records = library.data?.records ?? [];
  const total = library.data?.total ?? 0;
  return (
    <div className="mx-auto w-full space-y-5">
      <PageHeader spec={{ ...spec, primaryAction: undefined }} />
      <div className="grid gap-5 xl:grid-cols-[minmax(0,1fr)_380px]">
        <Card className="shadow-none">
          <CardHeader className="border-b p-4">
            <div className="flex flex-wrap gap-3">
              <div className="relative min-w-0 flex-1">
                <Search className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
                <Input
                  className="pl-9"
                  value={search}
                  onChange={(event) => {
                    setPage(1);
                    setSearch(event.target.value);
                  }}
                  placeholder="Search asset name"
                />
              </div>
              <div className="relative w-56">
                <Tag className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
                <Input
                  className="pl-9"
                  value={tag}
                  onChange={(event) => {
                    setPage(1);
                    setTag(event.target.value);
                  }}
                  placeholder="Filter by tag"
                />
              </div>
              <input
                ref={fileInput}
                type="file"
                className="hidden"
                accept={marketingAssetMimeTypes.join(',')}
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  event.target.value = '';
                  if (file) upload.mutate(file);
                }}
              />
              <Button
                variant="outline"
                disabled={upload.isPending}
                onClick={() => fileInput.current?.click()}
              >
                {upload.isPending ? (
                  <LoaderCircle className="size-4 animate-spin" />
                ) : (
                  <Upload className="size-4" />
                )}
                Upload image or video
              </Button>
            </div>
          </CardHeader>
          <CardContent className="overflow-x-auto p-0">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Asset</TableHead>
                  <TableHead>Tags</TableHead>
                  <TableHead>Source</TableHead>
                  <TableHead>Size</TableHead>
                  <TableHead className="text-right">Action</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {records.length ? (
                  records.map((asset) => (
                    <TableRow key={asset.id}>
                      <TableCell>
                        <p className="font-medium">{asset.name}</p>
                        <p className="text-xs text-muted-foreground">{asset.created_by_name}</p>
                      </TableCell>
                      <TableCell className="max-w-56 truncate text-xs text-muted-foreground">
                        {asset.tags.length ? asset.tags.join(', ') : '—'}
                      </TableCell>
                      <TableCell>
                        <StatusBadge value={asset.source} />
                      </TableCell>
                      <TableCell>{formatSize(asset.size_bytes)}</TableCell>
                      <TableCell className="text-right">
                        <div className="flex justify-end gap-2">
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => preview.mutate(asset.object_file_id)}
                          >
                            <ImageIcon /> Preview
                          </Button>
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={archive.isPending}
                            onClick={() => archive.mutate(asset.id)}
                          >
                            <Archive /> Archive
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  ))
                ) : (
                  <TableRow>
                    <TableCell colSpan={5} className="h-28 text-center text-muted-foreground">
                      No pictures or videos here yet. Upload one, or make one in AI Studio and save
                      it.
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </CardContent>
          <TablePagination page={page} pageSize={25} total={total} onPageChange={setPage} />
        </Card>
        <Card className="shadow-none">
          <CardHeader className="border-b p-4 text-sm font-medium">Preview</CardHeader>
          <CardContent className="p-4">
            {preview.data ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={preview.data.download_url}
                alt="Marketing asset"
                className="max-h-[420px] w-full rounded-lg border object-contain"
              />
            ) : (
              <p className="text-sm text-muted-foreground">
                Choose an asset to preview it. Links are private and short-lived.
              </p>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
