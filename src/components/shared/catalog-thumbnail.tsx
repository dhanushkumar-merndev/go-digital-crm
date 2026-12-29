'use client';

import { useState } from 'react';
import { cn } from '@/lib/utils';
import { fallbackAccessoryImage, fallbackVehicleImage } from '@/lib/vehicle-image';

const sizeClasses = {
  sm: 'h-9 w-12 rounded-md',
  md: 'h-11 w-14 rounded-lg',
  lg: 'h-16 w-22 rounded-xl',
} as const;

/** Compact studio-framed thumbnail for vehicles, test-drive units, and accessories. */
export function CatalogThumbnail({
  src,
  alt,
  size = 'md',
  square = false,
  className,
}: {
  src: string;
  alt: string;
  size?: keyof typeof sizeClasses;
  square?: boolean;
  className?: string;
}) {
  // A photo that cannot be loaded shows the sample picture instead of a broken frame. `alt` names
  // the model, which is what the sample is chosen by.
  const [failed, setFailed] = useState<string | null>(null);
  const sample = square ? fallbackAccessoryImage('EXTERIOR') : fallbackVehicleImage(alt);
  const squareClass =
    size === 'sm'
      ? 'size-9 rounded-md'
      : size === 'md'
        ? 'size-11 rounded-lg'
        : 'size-16 rounded-xl';
  return (
    <div
      className={cn(
        'shrink-0 overflow-hidden border border-slate-200/90 bg-slate-50',
        square ? squareClass : sizeClasses[size],
        className,
      )}
    >
      {/* Uses plain <img> so short-lived presigned Tigris URLs and static demo SVGs/PNGs render seamlessly. */}
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={!src || failed === src ? sample : src}
        alt={alt}
        loading="lazy"
        className="h-full w-full object-cover"
        onError={() => setFailed(src)}
      />
    </div>
  );
}
