'use client';

import { usePathname, useSearchParams } from 'next/navigation';
import { replaceQueryString } from '@/lib/navigation/replace-query-string';
import { HelpSheet } from './help-sheet';

/** Our answer to a ticket, opened from its notification on any page (`?help=<ticket id>`). */
export function HelpHost() {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const id = searchParams.get('help');
  if (!id) return null;
  return (
    <HelpSheet
      open
      ticketId={id}
      onOpenChange={(open) => {
        if (open) return;
        const params = new URLSearchParams(searchParams);
        params.delete('help');
        replaceQueryString(pathname, params.toString());
      }}
    />
  );
}
