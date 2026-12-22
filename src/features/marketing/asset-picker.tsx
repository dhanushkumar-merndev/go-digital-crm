'use client';

import { useQuery } from '@tanstack/react-query';
import { Check, Video } from 'lucide-react';
import { cn } from '@/lib/utils';
import { getMarketingAssetUrl } from './marketing-asset-upload-api';

export type PickableAsset = {
  id: string;
  name: string;
  object_file_id: string;
  mime_type: string | null;
};

/**
 * Short-lived links for Asset Library files, one batch per screen. An uploaded file and a saved AI
 * image are signed by different functions; `getMarketingAssetUrl` tries both.
 */
export function useMarketingAssetUrls(objectFileIds: Array<string | null | undefined>) {
  const ids = [...new Set(objectFileIds.filter((id): id is string => Boolean(id)))]
    .sort()
    .slice(0, 50);
  return useQuery({
    queryKey: ['marketing-asset-urls', ids],
    queryFn: async () => {
      const entries = await Promise.allSettled(
        ids.map(async (id) => [id, (await getMarketingAssetUrl(id)).download_url] as const),
      );
      const urls: Record<string, string> = {};
      for (const entry of entries)
        if (entry.status === 'fulfilled') urls[entry.value[0]] = entry.value[1];
      return urls;
    },
    enabled: ids.length > 0,
    staleTime: 3 * 60_000,
    gcTime: 5 * 60_000,
  });
}

/**
 * Pick a picture or video by seeing it (owner review 2026-12-17): a grid of the Asset Library's
 * latest files with a "No picture" tile first. Links are short-lived and fetched in one batch.
 */
export function AssetPicker({
  assets,
  value,
  onChange,
}: {
  assets: PickableAsset[];
  value: string;
  onChange: (assetId: string) => void;
}) {
  const urls = useMarketingAssetUrls(
    assets
      .filter((asset) => !asset.mime_type?.startsWith('video/'))
      .map((asset) => asset.object_file_id),
  );
  return (
    <div
      role="radiogroup"
      aria-label="Picture or video"
      className="grid max-h-64 grid-cols-4 gap-2 overflow-y-auto rounded-lg border border-slate-200 bg-slate-50/60 p-2 sm:grid-cols-6"
    >
      <Tile selected={!value} label="No picture" onSelect={() => onChange('')}>
        <span className="text-xs text-heading-soft">No picture</span>
      </Tile>
      {assets.map((asset) => {
        const video = asset.mime_type?.startsWith('video/') ?? false;
        const url = video ? null : urls.data?.[asset.object_file_id];
        return (
          <Tile
            key={asset.id}
            selected={value === asset.id}
            label={asset.name}
            onSelect={() => onChange(asset.id)}
          >
            {url ? (
              // eslint-disable-next-line @next/next/no-img-element -- short-lived private link
              <img src={url} alt="" className="size-full object-cover" />
            ) : video ? (
              <Video className="size-5 text-slate-400" />
            ) : (
              <span className="px-1 text-center text-[11px] leading-tight text-heading-soft">
                {asset.name}
              </span>
            )}
          </Tile>
        );
      })}
    </div>
  );
}

function Tile({
  selected,
  label,
  onSelect,
  children,
}: {
  selected: boolean;
  label: string;
  onSelect: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      aria-label={label}
      title={label}
      onClick={onSelect}
      className={cn(
        'relative grid aspect-square place-items-center overflow-hidden rounded-md border bg-white',
        selected
          ? 'border-blue-600 ring-2 ring-blue-200'
          : 'border-slate-200 hover:border-slate-300',
      )}
    >
      {children}
      {selected ? (
        <span className="absolute right-1 top-1 grid size-4 place-items-center rounded-full bg-blue-600 text-white">
          <Check className="size-3" />
        </span>
      ) : null}
    </button>
  );
}
