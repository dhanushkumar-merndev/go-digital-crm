'use client';

import { useQuery } from '@tanstack/react-query';
import { z } from 'zod';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { createClient } from '@/lib/supabase/client';
import { LEAD_OWNER_NOBODY, type LeadQuery } from './lead-workspace-query';

const leadFilterPeopleSchema = z.object({
  branches: z.array(z.object({ id: z.string(), name: z.string() })),
  teams: z.array(z.object({ id: z.string(), name: z.string(), branch_id: z.string() })),
  people: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      active: z.boolean(),
      role: z.string(),
      team_ids: z.array(z.string()),
    }),
  ),
});
type LeadFilterPeople = z.infer<typeof leadFilterPeopleSchema>;

async function fetchLeadFilterPeople(signal?: AbortSignal) {
  const request = createClient().rpc('get_lead_filter_people');
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return leadFilterPeopleSchema.parse(data);
}

const ALL = 'all';
type Picked = Pick<LeadQuery, 'branch' | 'team' | 'owner'>;

/** Keeps the three choices true together: a team of the showroom, a person of the team. */
function settle(next: Picked, options: LeadFilterPeople): Picked {
  const teams = options.teams.filter((team) => !next.branch || team.branch_id === next.branch);
  const team = teams.some((row) => row.id === next.team) ? next.team : '';
  const teamIds = team ? [team] : teams.map((row) => row.id);
  const keepsOwner =
    next.owner === LEAD_OWNER_NOBODY ||
    options.people.some(
      (person) => person.id === next.owner && person.team_ids.some((id) => teamIds.includes(id)),
    );
  return { branch: next.branch, team, owner: keepsOwner ? next.owner : '' };
}

/**
 * Showroom, team and person for a manager's lead list. The server offers only what the manager may
 * already see and checks the choice again. With one showroom or one team there is nothing to pick.
 */
export function LeadPeopleFilter({
  value,
  onChange,
}: {
  value: Picked;
  onChange: (next: Picked) => void;
}) {
  const queryScope = workspaceQueryScope(useWorkspaceSession());
  const people = useQuery({
    queryKey: ['lead-filter-people', ...queryScope],
    queryFn: ({ signal }) => fetchLeadFilterPeople(signal),
    staleTime: 5 * 60_000,
  });
  const options = people.data;
  if (!options?.people.length && !options?.teams.length) return null;

  const teams = options.teams.filter((team) => !value.branch || team.branch_id === value.branch);
  const teamIds = value.team ? [value.team] : teams.map((team) => team.id);
  const shown = options.people.filter((person) =>
    person.team_ids.some((id) => teamIds.includes(id)),
  );
  const groups = [
    {
      label: 'Sales Consultants',
      rows: shown.filter((p) => p.active && p.role === 'Sales Consultant'),
    },
    { label: 'Telecallers', rows: shown.filter((p) => p.active && p.role === 'Telecaller') },
    { label: 'Left, leads still open', rows: shown.filter((p) => !p.active) },
  ].filter((group) => group.rows.length);
  const pick = (change: Partial<Picked>) => onChange(settle({ ...value, ...change }, options));
  // Two teams of different showrooms can share a name ("Team A").
  const teamName = (team: LeadFilterPeople['teams'][number]) =>
    options.branches.length > 1 && !value.branch
      ? `${team.name} · ${options.branches.find((b) => b.id === team.branch_id)?.name ?? ''}`
      : team.name;

  return (
    <div className="mt-2.5 grid grid-cols-2 items-end gap-2.5 sm:grid-cols-3 lg:max-w-2xl">
      {options.branches.length > 1 ? (
        <label className="grid min-w-0 gap-1 text-[10px] font-medium text-label">
          Showroom
          <Select
            value={value.branch || ALL}
            onValueChange={(branch) => pick({ branch: branch === ALL ? '' : branch })}
          >
            <SelectTrigger className="h-8 bg-white text-[10px]">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>All showrooms</SelectItem>
              {options.branches.map((branch) => (
                <SelectItem key={branch.id} value={branch.id}>
                  {branch.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </label>
      ) : null}
      {options.teams.length > 1 ? (
        <label className="grid min-w-0 gap-1 text-[10px] font-medium text-label">
          Team
          <Select
            value={value.team || ALL}
            onValueChange={(team) => pick({ team: team === ALL ? '' : team })}
          >
            <SelectTrigger className="h-8 bg-white text-[10px]">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>All teams</SelectItem>
              {teams.map((team) => (
                <SelectItem key={team.id} value={team.id}>
                  {teamName(team)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </label>
      ) : null}
      <label className="grid min-w-0 gap-1 text-[10px] font-medium text-label">
        Assigned to
        <Select
          value={value.owner || ALL}
          onValueChange={(owner) => pick({ owner: owner === ALL ? '' : owner })}
        >
          <SelectTrigger className="h-8 bg-white text-[10px]">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>Everyone</SelectItem>
            <SelectItem value={LEAD_OWNER_NOBODY}>Nobody yet</SelectItem>
            {groups.map((group) => (
              <SelectGroup key={group.label}>
                <SelectLabel>{group.label}</SelectLabel>
                {group.rows.map((person) => (
                  <SelectItem key={person.id} value={person.id}>
                    {person.name}
                  </SelectItem>
                ))}
              </SelectGroup>
            ))}
          </SelectContent>
        </Select>
      </label>
    </div>
  );
}
