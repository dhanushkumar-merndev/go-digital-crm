'use client';

import { useQuery } from '@tanstack/react-query';
import { ArrowRight, CheckCircle2, Circle } from 'lucide-react';
import Link from 'next/link';
import { z } from 'zod';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { SectionCard } from '@/components/shared/section-card';
import { roleHasNavigationSlug } from '@/config/navigation';
import type { RoleKey } from '@/config/navigation/types';
import { createClient } from '@/lib/supabase/client';

const stepKeys = [
  'BRANCH',
  'TEAM',
  'PEOPLE',
  'LEAD_SOURCE',
  'ROUTING',
  'HOURS',
  'TARGETS',
] as const;
const checklistSchema = z.array(
  z.object({
    key: z.enum(stepKeys),
    done: z.boolean().optional(),
    missing: z.array(z.string()),
  }),
);

const steps: Record<(typeof stepKeys)[number], { title: string; todo: string; slug: string }> = {
  BRANCH: { title: 'Add your branches', todo: 'No active branch yet.', slug: 'branches' },
  TEAM: { title: 'A team in every branch', todo: 'Without a team', slug: 'teams' },
  PEOPLE: {
    title: 'A telecaller and a sales consultant in every team',
    todo: 'Someone is missing in',
    slug: 'users',
  },
  LEAD_SOURCE: {
    title: 'Connect where leads come from',
    todo: 'No lead source is connected yet.',
    slug: 'integrations',
  },
  ROUTING: {
    title: 'Every branch sends new leads to a team',
    todo: 'No default team in',
    slug: 'lead-assignment-settings',
  },
  HOURS: { title: 'Working hours of every branch', todo: 'Not set for', slug: 'branches' },
  TARGETS: {
    title: 'Car targets for this month',
    todo: 'Not set for',
    slug: 'targets-approval-rules',
  },
};

function names(list: string[]) {
  return list.length > 3
    ? `${list.slice(0, 3).join(', ')} and ${list.length - 3} more`
    : list.join(', ');
}

/** The Dashboard's setup steps. It leaves the page once everything is done. */
export function SetupChecklistCard({ role }: { role: RoleKey }) {
  const session = useWorkspaceSession();
  const query = useQuery({
    queryKey: ['setup-checklist', ...workspaceQueryScope(session)],
    queryFn: async ({ signal }) => {
      const { data, error } = await createClient().rpc('get_setup_checklist').abortSignal(signal);
      if (error) throw error;
      return checklistSchema.parse(data);
    },
    staleTime: 60_000,
  });
  if (!query.data) return null;
  // Nothing is "missing" from a branch that does not exist yet, so those steps wait for it.
  const isMissing = (key: (typeof stepKeys)[number]) =>
    query.data.some((row) => row.key === key && !(row.done ?? row.missing.length === 0));
  const noBranch = isMissing('BRANCH');
  const rows = query.data.map((row) => {
    const waitsFor =
      row.key === 'BRANCH' || row.key === 'LEAD_SOURCE'
        ? null
        : noBranch
          ? 'Add a branch first.'
          : row.key === 'PEOPLE' && !row.missing.length && isMissing('TEAM')
            ? 'Add the team first.'
            : null;
    return { ...row, waitsFor, done: !waitsFor && (row.done ?? row.missing.length === 0) };
  });
  const left = rows.filter((row) => !row.done);
  if (!left.length) return null;
  return (
    <SectionCard
      title="Finish setting up"
      description={`${rows.length - left.length} of ${rows.length} steps are done. This box goes away when all are.`}
      flush
    >
      <ul className="divide-y text-sm">
        {rows.map((row) => {
          const step = steps[row.key];
          const body = (
            <>
              {row.done ? (
                <CheckCircle2 className="size-4 shrink-0 text-emerald-600" aria-label="Done" />
              ) : (
                <Circle className="size-4 shrink-0 text-slate-400" aria-label="To do" />
              )}
              <span className="min-w-0 flex-1">
                <span className={row.done ? 'text-muted-foreground' : 'font-medium text-heading'}>
                  {step.title}
                </span>
                {row.done ? null : (
                  <span className="block text-xs text-muted-foreground">
                    {row.waitsFor ??
                      (row.missing.length ? `${step.todo}: ${names(row.missing)}` : step.todo)}
                  </span>
                )}
              </span>
            </>
          );
          return (
            <li key={row.key}>
              {!row.done && !row.waitsFor && roleHasNavigationSlug(role, step.slug) ? (
                <Link
                  href={`/${role}/${step.slug}`}
                  className="flex items-center gap-3 px-4 py-2.5 hover:bg-slate-50"
                >
                  {body}
                  <ArrowRight className="size-4 text-muted-foreground" />
                </Link>
              ) : (
                <div className="flex items-center gap-3 px-4 py-2.5">{body}</div>
              )}
            </li>
          );
        })}
      </ul>
    </SectionCard>
  );
}
