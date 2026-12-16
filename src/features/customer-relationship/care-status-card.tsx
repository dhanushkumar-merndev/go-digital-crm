'use client';

import { useQuery } from '@tanstack/react-query';
import { HeartHandshake } from 'lucide-react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { Badge } from '@/components/ui/badge';
import { Skeleton } from '@/components/ui/skeleton';
import { retryRpcRead } from '@/lib/supabase/read-rpc';
import { cn } from '@/lib/utils';
import {
  caseStatusVariant,
  fetchCustomerCareOverview,
  isOpenCase,
  type CareCaseStatus,
} from './customer-relationship-api';
import { ScoreChip, dateOnly } from './customer-relationship-shared';

/**
 * Customer Relationship on Customer 360: the calls after delivery and through the car's life with
 * their scores, and the customer's complaints and queries. Read only. The desk opens a case on
 * Customer Cases; a department manager opens a complaint sent to them in the reply sheet. Renders
 * nothing when there is nothing to show or the read fails.
 */
export function CareStatusCard({
  customerId,
  className,
}: {
  customerId: string;
  className?: string;
}) {
  const session = useWorkspaceSession();
  const pathname = usePathname();
  const role = pathname.split('/')[1] ?? '';
  const query = useQuery({
    queryKey: ['care-overview', ...workspaceQueryScope(session), customerId],
    queryFn: ({ signal }) => fetchCustomerCareOverview(customerId, signal),
    staleTime: 60_000,
    retry: retryRpcRead,
  });
  if (query.isPending) return <Skeleton className={cn('h-24 rounded-xl', className)} />;
  if (query.isError || !query.data) return null;
  const { calls, cases, can_open: desk, average_score: average } = query.data;
  if (!calls.length && !cases.length) return null;
  const caseHref = (id: string) =>
    desk ? `/${role}/customer-cases?view=ALL&case=${id}` : `${pathname}?complaint=${id}`;
  return (
    <div className={cn('rounded-xl border border-slate-200 bg-white p-4 text-sm', className)}>
      <div className="flex flex-wrap items-center gap-2">
        <HeartHandshake className="size-4 text-slate-500" />
        <span className="font-semibold text-heading">Customer Relationship</span>
        {average != null ? (
          <span className="text-xs text-muted-foreground">
            average score <ScoreChip score={average} />
          </span>
        ) : null}
      </div>
      {cases.length ? (
        <ul className="mt-3 space-y-2">
          {cases.map((row) => {
            const open = isOpenCase(row.status);
            const linked = desk || row.status === 'WITH_DEPARTMENT';
            const title = (
              <>
                <span className="font-medium text-heading">{row.case_number}</span> · {row.subject}
              </>
            );
            return (
              <li key={row.id} className="flex flex-wrap items-start justify-between gap-2">
                <span className="min-w-0 text-xs">
                  {linked ? (
                    <Link href={caseHref(row.id)} className="hover:underline">
                      {title}
                    </Link>
                  ) : (
                    title
                  )}
                  <span className="block text-[11px] text-muted-foreground">
                    {[row.category, row.department, `opened ${dateOnly(row.created_at)}`]
                      .filter(Boolean)
                      .join(' · ')}
                    {!open && row.resolution ? ` · ${row.resolution}` : ''}
                  </span>
                </span>
                <Badge
                  variant={caseStatusVariant[row.status as CareCaseStatus] ?? 'secondary'}
                  className="rounded px-2 py-0 text-[11px]"
                >
                  {row.stage}
                </Badge>
              </li>
            );
          })}
        </ul>
      ) : null}
      {calls.length ? (
        <div className="mt-3 flex flex-wrap gap-1.5">
          {calls.map((call) => {
            const label = `${call.call_type_label} · ${dateOnly(call.due_on)}${
              call.status === 'DONE' ? '' : ` · ${call.status.toLowerCase()}`
            }`;
            const chip = (
              <span
                className={cn(
                  'inline-flex items-center gap-1 rounded bg-slate-50 px-1.5 py-0.5 text-[11px] text-slate-700',
                  call.unhappy && 'bg-rose-50 text-rose-700',
                )}
              >
                {label}
                {call.score != null ? <ScoreChip score={call.score} /> : null}
              </span>
            );
            return desk ? (
              <Link key={call.id} href={`/${role}/follow-ups?view=ALL&call=${call.id}`}>
                {chip}
              </Link>
            ) : (
              <span key={call.id}>{chip}</span>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
