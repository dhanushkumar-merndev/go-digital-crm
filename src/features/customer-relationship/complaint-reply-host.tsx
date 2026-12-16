'use client';

import { usePathname, useSearchParams } from 'next/navigation';
import { replaceQueryString } from '@/lib/navigation/replace-query-string';
import { CareCaseSheet } from './care-case-sheet';

/**
 * The Complaint reply sheet for department managers (Sales, Finance, Insurance, RTO, Delivery and
 * Exchange Managers). A complaint sent to their department opens here from the notification or from
 * Customer 360 (`?complaint=<case id>` on any page): they read it, reply, and mark it done from their
 * side. The Customer Relationship desk itself opens cases on Customer Cases instead.
 */
export function ComplaintReplyHost() {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const caseId = searchParams.get('complaint');
  if (!caseId) return null;
  return (
    <CareCaseSheet
      caseId={caseId}
      onClose={() => {
        const params = new URLSearchParams(searchParams);
        params.delete('complaint');
        replaceQueryString(pathname, params.toString());
      }}
    />
  );
}
