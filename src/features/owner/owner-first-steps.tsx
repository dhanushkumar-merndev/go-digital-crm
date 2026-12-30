'use client';

import { useQuery } from '@tanstack/react-query';
import { ArrowRight } from 'lucide-react';
import Link from 'next/link';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { SectionCard } from '@/components/shared/section-card';
import { Button } from '@/components/ui/button';
import {
  fetchUserAdministrationOptions,
  fetchUserWorkspace,
} from '@/features/administration/users/user-workspace-api';

/**
 * What the owner of a new dealership does next, until the Client Admin adds the first showroom.
 * The dashboard's own numbers are kept for 30 minutes, so this asks for the showrooms itself.
 */
export function OwnerFirstSteps() {
  const session = useWorkspaceSession();
  const start = useQuery({
    queryKey: ['owner-first-steps', ...workspaceQueryScope(session)],
    queryFn: async () => {
      const [options, users] = await Promise.all([
        fetchUserAdministrationOptions('CLIENT_ADMIN_BOOTSTRAP'),
        fetchUserWorkspace(
          {
            page: 1,
            pageSize: 25,
            search: '',
            status: 'active',
            roleId: '',
            branchId: '',
            teamId: '',
            scope: 'all',
            sort: 'created-desc',
          },
          'CLIENT_ADMIN_BOOTSTRAP',
        ),
      ]);
      return { showrooms: options.branches.length, people: users.records };
    },
    staleTime: 60_000,
  });
  if (!start.data || start.data.showrooms) return null;
  const { people } = start.data;
  const working = people.find((person) => !person.invited);
  const step = working
    ? {
        title: `${working.full_name} is setting up your CRM`,
        detail:
          'Your numbers appear here once the first showroom is added. Your Client Admin adds showrooms, teams and staff.',
        action: 'See Client Admins',
      }
    : people[0]
      ? {
          title: `Waiting for ${people[0].full_name} to accept the invitation`,
          detail:
            'They got an email with a link to set a password. You can send it again from Client Admins.',
          action: 'See Client Admins',
        }
      : {
          title: 'Invite your Client Admin',
          detail:
            'This person adds your showrooms, teams and staff, and connects where your leads come from.',
          action: 'Invite Client Admin',
        };
  return (
    <SectionCard title="Your next step" description="Your dealership is approved and ready">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <p className="text-sm font-semibold text-heading">{step.title}</p>
          <p className="mt-1 text-xs text-muted-foreground">{step.detail}</p>
        </div>
        <Button asChild size="sm" variant={people.length ? 'outline' : 'default'}>
          <Link href="/business-owner/client-admins">
            {step.action}
            <ArrowRight className="size-4" />
          </Link>
        </Button>
      </div>
    </SectionCard>
  );
}
