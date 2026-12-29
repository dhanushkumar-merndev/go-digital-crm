'use client';

import { ImageOff } from 'lucide-react';
import { useState } from 'react';
import { cn } from '@/lib/utils';

/** A picture from the file store. One that cannot be loaded shows a plain mark, not a broken frame. */
export function StoredPicture({
  src,
  alt,
  className,
}: {
  src: string;
  alt: string;
  className?: string;
}) {
  const [failed, setFailed] = useState<string | null>(null);
  if (failed === src)
    return (
      <span
        role="img"
        aria-label={alt || 'Picture not available'}
        title="Picture not available"
        className={cn('grid min-h-10 place-items-center bg-slate-50 text-slate-400', className)}
      >
        <ImageOff className="size-5" aria-hidden />
      </span>
    );
  return (
    // Presigned links are short-lived, so the picture is not sent through the Next image optimiser.
    // eslint-disable-next-line @next/next/no-img-element
    <img src={src} alt={alt} className={className} onError={() => setFailed(src)} />
  );
}
