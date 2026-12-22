'use client';

import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Archive,
  ImageIcon,
  LayoutGrid,
  List,
  LoaderCircle,
  Search,
  Send,
  Tag,
  Upload,
  Video,
} from 'lucide-react';
import { usePathname, useRouter } from 'next/navigation';
import { useRef, useState } from 'react';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { ErrorState } from '@/components/shared/page-states';
import { TablePagination } from '@/components/shared/table-pagination';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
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
import { toast } from '@/components/ui/toast';
import { useDebouncedValue } from '@/hooks/use-debounced-value';
import type { PageSpec } from '@/lib/domain';
import { cn } from '@/lib/utils';
import {
  archiveMarketingAsset,
  fetchMarketingAssetLibrary,
  marketingAssetLibraryKey,
  type MarketingAsset,
} from './ai-image-creation-api';
import { useMarketingAssetUrls } from './asset-picker';
import {
  marketingAssetMimeTypes,
  marketingAssetUploadMessage,
  uploadMarketingAsset,
} from './marketing-asset-upload-api';
import { dateOnly, istDate } from './marketing-desk-shared';
import { PostComposer, type ComposerSeed } from './post-composer';

const PAGE_SIZE = 25;

function formatSize(bytes: number) {
  return bytes > 1024 * 1024
    ? `${(bytes / 1024 / 1024).toFixed(1)} MB`
    : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

const sourceLabel = (source: MarketingAsset['source']) =>
  source === 'AI_GENERATED' ? 'Made in AI Studio' : 'Uploaded';

/**
 * The Asset Library (owner review 2026-12-21): pictures are shown as pictures. A grid by default,
 * a list when you need tags and sizes side by side, and the preview in a right sheet with
 * "Use in a post", so a picture goes onto the calendar without leaving the page.
 */
export function AssetLibraryWorkspace({ spec, isLead }: { spec: PageSpec; isLead: boolean }) {
  const router = useRouter();
  const role = usePathname().split('/')[1] ?? '';
  const [page, setPage] = useState(1);
  const [searchInput, setSearchInput] = useState('');
  const [tagInput, setTagInput] = useState('');
  const search = useDebouncedValue(searchInput.trim(), 300);
  const tag = useDebouncedValue(tagInput.trim(), 300);
  const [view, setView] = useState<'GRID' | 'LIST'>('GRID');
  const [opened, setOpened] = useState<MarketingAsset | null>(null);
  const [composer, setComposer] = useState<ComposerSeed | null>(null);
  const client = useQueryClient();
  const library = useQuery({
    queryKey: [...marketingAssetLibraryKey(page, search, tag), PAGE_SIZE],
    queryFn: () => fetchMarketingAssetLibrary({ page, pageSize: PAGE_SIZE, search, tag }),
    placeholderData: keepPreviousData,
    staleTime: 30_000,
  });
  const records = library.data?.records ?? [];
  const total = library.data?.total ?? 0;
  const urls = useMarketingAssetUrls(
    records
      .filter((asset) => !asset.mime_type.startsWith('video/'))
      .map((asset) => asset.object_file_id),
  );
  const archive = useMutation({
    meta: { toast: false },
    mutationFn: archiveMarketingAsset,
    onSuccess: () => {
      setOpened(null);
      toast.add({
        type: 'success',
        title: 'Moved out of the library',
        description: 'Posts that already used it still show it.',
      });
      void client.invalidateQueries({ queryKey: ['marketing-asset-library'] });
    },
    onError: () =>
      toast.add({
        type: 'error',
        title: 'Not archived',
        description: 'Check that you have marketing access, then try again.',
      }),
  });

  const fileInput = useRef<HTMLInputElement>(null);
  const upload = useMutation({
    meta: { toast: false },
    mutationFn: uploadMarketingAsset,
    onSuccess: () => {
      toast.add({
        type: 'success',
        title: 'Uploaded',
        description: 'Pick it when you write a post.',
      });
      setPage(1);
      void client.invalidateQueries({ queryKey: ['marketing-asset-library'] });
    },
    onError: (error) =>
      toast.add({
        type: 'error',
        title: 'Upload failed',
        description: marketingAssetUploadMessage(error),
      }),
  });
  const pickFile = () => fileInput.current?.click();
  const uploadButton = (
    <>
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
      <Button disabled={upload.isPending} onClick={pickFile}>
        {upload.isPending ? (
          <LoaderCircle className="size-4 animate-spin" />
        ) : (
          <Upload className="size-4" />
        )}
        {upload.isPending ? 'Uploading…' : 'Upload'}
      </Button>
    </>
  );

  if (library.isError)
    return (
      <PageShell>
        <PageHeader spec={{ ...spec, primaryAction: undefined }} />
        <ErrorState
          title="The asset library could not be loaded"
          description="Check that you have marketing access, then try again."
          reference="GDM-MARKETING-ASSETS"
          onRetry={() => void library.refetch()}
          retrying={library.isFetching}
        />
      </PageShell>
    );

  const filtered = Boolean(searchInput || tagInput);
  const thumb = (asset: MarketingAsset, className: string, iconClass = 'size-6') => {
    const video = asset.mime_type.startsWith('video/');
    const url = video ? null : urls.data?.[asset.object_file_id];
    return (
      <div
        className={cn(
          'flex items-center justify-center overflow-hidden bg-slate-100 text-slate-400',
          className,
        )}
      >
        {url ? (
          // eslint-disable-next-line @next/next/no-img-element -- short-lived private link
          <img src={url} alt="" className="size-full object-cover" />
        ) : video ? (
          <Video className={iconClass} />
        ) : urls.isPending ? (
          <Skeleton className="size-full rounded-none" />
        ) : (
          <ImageIcon className={iconClass} />
        )}
      </div>
    );
  };

  return (
    <PageShell>
      <PageHeader spec={{ ...spec, primaryAction: undefined }} actions={uploadButton} />
      <Card className="sales-consultant-list-card overflow-hidden border-slate-200/90 shadow-none">
        <CardHeader className="border-b p-4">
          <div className="flex flex-wrap items-end gap-3">
            <label className="grid min-w-56 flex-1 gap-1 text-xs font-medium text-[var(--label)]">
              Search
              <span className="relative">
                <Search className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
                <Input
                  className="h-8 bg-white pl-9"
                  value={searchInput}
                  onChange={(event) => {
                    setPage(1);
                    setSearchInput(event.target.value);
                  }}
                  placeholder="Picture or video name"
                />
              </span>
            </label>
            <label className="grid w-52 gap-1 text-xs font-medium text-[var(--label)]">
              Tag
              <span className="relative">
                <Tag className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
                <Input
                  className="h-8 bg-white pl-9"
                  value={tagInput}
                  onChange={(event) => {
                    setPage(1);
                    setTagInput(event.target.value);
                  }}
                  placeholder="e.g. diwali"
                />
              </span>
            </label>
            {filtered ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-8"
                onClick={() => {
                  setSearchInput('');
                  setTagInput('');
                  setPage(1);
                }}
              >
                Clear filters
              </Button>
            ) : null}
            <div
              role="radiogroup"
              aria-label="Show as"
              className="ml-auto flex h-8 overflow-hidden rounded-md border border-slate-200 bg-white"
            >
              {(
                [
                  ['GRID', LayoutGrid, 'Grid'],
                  ['LIST', List, 'List'],
                ] as const
              ).map(([value, Icon, label]) => (
                <button
                  key={value}
                  type="button"
                  role="radio"
                  aria-checked={view === value}
                  aria-label={label}
                  title={label}
                  onClick={() => setView(value)}
                  className={cn(
                    'grid w-9 place-items-center text-slate-500 hover:bg-slate-50',
                    view === value && 'bg-blue-50 text-blue-700',
                  )}
                >
                  <Icon className="size-4" />
                </button>
              ))}
            </div>
          </div>
        </CardHeader>
        <CardContent className="p-0">
          {library.isPending ? (
            <div className="grid grid-cols-2 gap-4 p-4 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
              {Array.from({ length: 8 }, (_, index) => (
                <Skeleton key={index} className="aspect-square w-full rounded-lg" />
              ))}
            </div>
          ) : !records.length ? (
            filtered ? (
              <p className="px-4 py-12 text-center text-sm text-muted-foreground">
                Nothing matches these filters.
              </p>
            ) : (
              <button
                type="button"
                onClick={pickFile}
                className="m-4 flex w-[calc(100%-2rem)] flex-col items-center gap-2 rounded-lg border-2 border-dashed border-slate-200 px-4 py-12 text-center hover:border-blue-300 hover:bg-blue-50/40"
              >
                <Upload className="size-6 text-blue-600" />
                <span className="font-medium text-heading">Upload your first picture or video</span>
                <span className="text-sm text-muted-foreground">
                  Or make one in AI Studio and save it here. JPG, PNG, WebP or MP4.
                </span>
              </button>
            )
          ) : view === 'GRID' ? (
            <div className="grid grid-cols-2 gap-4 p-4 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
              {records.map((asset) => (
                <button
                  key={asset.id}
                  type="button"
                  onClick={() => setOpened(asset)}
                  className="group overflow-hidden rounded-lg border border-slate-200 bg-white text-left transition hover:border-blue-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
                >
                  {thumb(asset, 'aspect-square w-full')}
                  <div className="space-y-0.5 border-t border-slate-100 px-3 py-2">
                    <p className="truncate text-sm font-medium text-heading" title={asset.name}>
                      {asset.name}
                    </p>
                    <p className="truncate text-xs text-muted-foreground">
                      {sourceLabel(asset.source)} · {formatSize(asset.size_bytes)}
                    </p>
                  </div>
                </button>
              ))}
            </div>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Picture or video</TableHead>
                  <TableHead>Tags</TableHead>
                  <TableHead>Added</TableHead>
                  <TableHead>Size</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {records.map((asset) => (
                  <TableRow
                    key={asset.id}
                    className="cursor-pointer hover:bg-slate-50/80"
                    onClick={() => setOpened(asset)}
                  >
                    <TableCell>
                      <div className="flex items-center gap-3">
                        {thumb(asset, 'size-10 shrink-0 rounded-md', 'size-4')}
                        <div className="min-w-0">
                          <p className="truncate font-medium" title={asset.name}>
                            {asset.name}
                          </p>
                          <p className="text-xs text-muted-foreground">
                            {sourceLabel(asset.source)}
                          </p>
                        </div>
                      </div>
                    </TableCell>
                    <TableCell className="max-w-56 truncate text-xs text-muted-foreground">
                      {asset.tags.length ? asset.tags.join(', ') : '—'}
                    </TableCell>
                    <TableCell className="whitespace-nowrap text-sm">
                      {dateOnly(asset.created_at)}
                      <span className="block text-xs text-muted-foreground">
                        {asset.created_by_name}
                      </span>
                    </TableCell>
                    <TableCell>{formatSize(asset.size_bytes)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
        {records.length ? (
          <TablePagination page={page} pageSize={PAGE_SIZE} total={total} onPageChange={setPage} />
        ) : null}
      </Card>

      <Sheet open={opened !== null} onOpenChange={(open) => !open && setOpened(null)}>
        <SheetContent className="flex flex-col sm:max-w-xl">
          {opened ? (
            <>
              <SheetHeader className="border-b">
                <SheetTitle className="truncate" title={opened.name}>
                  {opened.name}
                </SheetTitle>
                <SheetDescription>
                  {sourceLabel(opened.source)} by {opened.created_by_name} ·{' '}
                  {dateOnly(opened.created_at)}
                </SheetDescription>
              </SheetHeader>
              <div className="flex-1 space-y-4 overflow-y-auto p-4">
                <div className="overflow-hidden rounded-lg border border-slate-200 bg-slate-50">
                  {opened.mime_type.startsWith('video/') ? (
                    <div className="grid aspect-video place-items-center text-sm text-muted-foreground">
                      <Video className="size-8" />
                    </div>
                  ) : urls.data?.[opened.object_file_id] ? (
                    // eslint-disable-next-line @next/next/no-img-element -- short-lived private link
                    <img
                      src={urls.data[opened.object_file_id]}
                      alt={opened.name}
                      className="max-h-[480px] w-full object-contain"
                    />
                  ) : (
                    <div className="grid aspect-square place-items-center text-sm text-muted-foreground">
                      Preview is not available right now.
                    </div>
                  )}
                </div>
                <dl className="grid grid-cols-2 gap-3 text-sm">
                  <div>
                    <dt className="text-xs text-muted-foreground">Size</dt>
                    <dd className="font-medium text-heading">{formatSize(opened.size_bytes)}</dd>
                  </div>
                  <div>
                    <dt className="text-xs text-muted-foreground">Type</dt>
                    <dd className="font-medium text-heading">
                      {opened.mime_type.startsWith('video/') ? 'Video' : 'Picture'}
                    </dd>
                  </div>
                  <div className="col-span-2">
                    <dt className="text-xs text-muted-foreground">Tags</dt>
                    <dd className="font-medium text-heading">
                      {opened.tags.length ? opened.tags.join(', ') : 'No tags'}
                    </dd>
                  </div>
                </dl>
              </div>
              <SheetFooter className="border-t">
                <Button
                  variant="outline"
                  disabled={archive.isPending}
                  onClick={() => archive.mutate(opened.id)}
                >
                  <Archive className="size-4" /> Archive
                </Button>
                <Button
                  onClick={() => {
                    setComposer({ date: istDate(1), title: opened.name, assetId: opened.id });
                    setOpened(null);
                  }}
                >
                  <Send className="size-4" /> Use in a post
                </Button>
              </SheetFooter>
            </>
          ) : null}
        </SheetContent>
      </Sheet>

      {composer ? (
        <PostComposer
          seed={composer}
          isLead={isLead}
          onClose={() => setComposer(null)}
          onSaved={(groupId) => {
            setComposer(null);
            router.push(`/${role}/content-planner?group=${groupId}`);
          }}
        />
      ) : null}
    </PageShell>
  );
}
