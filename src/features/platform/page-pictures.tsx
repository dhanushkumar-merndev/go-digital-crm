'use client';

import { useQuery } from '@tanstack/react-query';
import { z } from 'zod';
import { EChart } from '@/components/charts/e-chart';
import { EmptyState } from '@/components/shared/page-states';
import { SectionCard } from '@/components/shared/section-card';
import { Skeleton } from '@/components/ui/skeleton';
import { plainAction } from '@/lib/plain-action';
import { createClient } from '@/lib/supabase/client';

const point = z.object({
  name: z.string(),
  value: z.coerce.number(),
  secondary: z.coerce.number().optional(),
});
const schema = z.object({ left: z.array(point), right: z.array(point).optional() });

type Side = { title: string; description: string; kind: 'bar' | 'row'; names?: [string, string] };
const pages: Record<'owners' | 'reviews' | 'support' | 'audit', { left: Side; right?: Side }> = {
  owners: {
    left: {
      title: 'When owners last signed in',
      description: 'An owner who stays away may need a call.',
      kind: 'row',
    },
  },
  reviews: {
    left: {
      title: 'Sent in and answered',
      description: 'The last 6 months.',
      kind: 'bar',
      names: ['Sent in', 'Answered'],
    },
    right: {
      title: 'How long they waited',
      description: 'From sending their details to your answer.',
      kind: 'row',
    },
  },
  support: {
    left: {
      title: 'Asked and accepted',
      description: 'Support sessions in the last 6 months.',
      kind: 'bar',
      names: ['Asked', 'Accepted'],
    },
    right: {
      title: 'What needed fixing',
      description: 'The parts you asked to open.',
      kind: 'row',
    },
  },
  audit: {
    left: {
      title: 'Recorded each day',
      description: 'The last 14 days, all dealerships.',
      kind: 'bar',
    },
    right: { title: 'What happened most', description: 'The last 14 days.', kind: 'row' },
  },
};

/** The pictures at the top of a Super Admin list page. A failure hides them, never the list. */
export function PagePictures({ page }: { page: keyof typeof pages }) {
  const query = useQuery({
    queryKey: ['platform-page-pictures', page],
    queryFn: async ({ signal }) => {
      const { data, error } = await createClient()
        .rpc('get_platform_page_pictures', { target_page: page })
        .abortSignal(signal);
      if (error) throw error;
      return schema.parse(data);
    },
  });
  if (query.isError) return null;
  const sides = pages[page].right
    ? ([
        ['left', pages[page].left],
        ['right', pages[page].right],
      ] as const)
    : ([['left', pages[page].left]] as const);
  return (
    <div className={sides.length > 1 ? 'grid gap-4 xl:grid-cols-2' : ''}>
      {sides.map(([key, side]) => {
        const rows = query.data?.[key as 'left' | 'right'] ?? [];
        return (
          <SectionCard
            key={key}
            title={side!.title}
            description={side!.description}
            className="min-w-0"
          >
            {query.isPending ? (
              <Skeleton className="h-52" />
            ) : rows.some((row) => row.value || row.secondary) ? (
              <EChart
                kind="bar"
                horizontal={side!.kind === 'row'}
                className="h-52"
                seriesNames={side!.names ?? ['Count', '']}
                data={
                  page === 'audit' && key === 'right'
                    ? rows.map((row) => ({ ...row, name: plainAction(row.name) }))
                    : rows
                }
              />
            ) : (
              <EmptyState bare title="Nothing to show yet" />
            )}
          </SectionCard>
        );
      })}
    </div>
  );
}
