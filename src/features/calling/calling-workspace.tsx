'use client';

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Pencil, Plus, Trash2 } from 'lucide-react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useState } from 'react';
import { EChart } from '@/components/charts/e-chart';
import { KpiGrid } from '@/components/shared/kpi-grid';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { SectionCard } from '@/components/shared/section-card';
import { TablePagination } from '@/components/shared/table-pagination';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { toast } from '@/components/ui/toast';
import type { PageSpec } from '@/lib/domain';
import { duration, inr, useVoice, when } from './use-voice';
import { voiceErrorMessage, voiceSend } from './voice-api';
import { CallerStars } from './caller-stars';
import { callStatus, handledByLabel } from './voice-call-labels';
import { VoiceCallSheet } from './voice-call-sheet';
import { KnowledgeWorkspace } from './voice-knowledge';
import { VoiceLiveBoard } from './voice-live-board';
import type {
  Agent,
  BillingSummary,
  CallList,
  IvrAction,
  IvrMenu,
  Me,
  PhoneNumber,
  Team,
  User,
  SharingSettings,
} from './voice-types';

/**
 * Calling for Client Admin and System Administrator: the dealership's numbers, where
 * incoming calls go, the call teams that answer them, IVR menus, AI agents, knowledge
 * bases and the call history, all served by the built-in voice server.
 */
const views = ['overview', 'numbers', 'teams', 'menus', 'agents', 'knowledge', 'calls'] as const;
type View = (typeof views)[number];

type Targets = { menus: IvrMenu[]; teams: Team[]; agents: Agent[] };

function describeAction(action: IvrAction | null, targets: Targets) {
  if (!action) return 'Not answered';
  switch (action.type) {
    case 'menu':
      return `Menu: ${targets.menus.find((menu) => menu.id === action.id)?.name ?? 'removed'}`;
    case 'team':
      return `Team: ${targets.teams.find((team) => team.id === action.id)?.name ?? 'removed'}`;
    case 'agent':
      return `AI agent: ${targets.agents.find((agent) => agent.id === action.id)?.name ?? 'removed'}`;
    case 'message':
      return 'Plays a message';
    case 'voicemail':
      return 'Voicemail';
    case 'hangup':
      return 'Hang up';
  }
}

/** A route as one Select value: `none`, `voicemail`, `hangup` or `<type>:<id>`. */
function routeValue(action: IvrAction | null) {
  if (!action) return 'none';
  if (action.type === 'menu' || action.type === 'team' || action.type === 'agent')
    return `${action.type}:${action.id}`;
  return action.type;
}

function routeFrom(value: string, previous: IvrAction | null): IvrAction | null {
  if (value === 'none') return null;
  if (value === 'voicemail') return { type: 'voicemail' };
  if (value === 'hangup') return { type: 'hangup' };
  if (value === 'message') return previous?.type === 'message' ? previous : null;
  const [type, id] = value.split(':');
  if (type === 'menu') return { type: 'menu', id };
  if (type === 'team') return { type: 'team', id };
  if (type === 'agent') return { type: 'agent', id };
  return null;
}

function RoutePicker({
  value,
  onChange,
  targets,
  allowNone,
}: {
  value: IvrAction | null;
  onChange: (value: IvrAction | null) => void;
  targets: Targets;
  allowNone?: boolean;
}) {
  return (
    <Select value={routeValue(value)} onValueChange={(next) => onChange(routeFrom(next, value))}>
      <SelectTrigger>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {allowNone ? <SelectItem value="none">Not answered</SelectItem> : null}
        {targets.menus.map((menu) => (
          <SelectItem key={menu.id} value={`menu:${menu.id}`}>
            Menu: {menu.name}
          </SelectItem>
        ))}
        {targets.teams.map((team) => (
          <SelectItem key={team.id} value={`team:${team.id}`}>
            Team: {team.name}
          </SelectItem>
        ))}
        {targets.agents.map((agent) => (
          <SelectItem key={agent.id} value={`agent:${agent.id}`}>
            AI agent: {agent.name}
          </SelectItem>
        ))}
        {value?.type === 'message' ? (
          <SelectItem value="message">Plays a message</SelectItem>
        ) : null}
        <SelectItem value="voicemail">Voicemail</SelectItem>
        <SelectItem value="hangup">Hang up</SelectItem>
      </SelectContent>
    </Select>
  );
}

function useVoiceWrite(paths: string[]) {
  const queryClient = useQueryClient();
  return useMutation({
    meta: { toast: false },
    mutationFn: ({
      method,
      path,
      body,
    }: {
      method: 'POST' | 'PUT' | 'DELETE';
      path: string;
      body?: unknown;
      done: string;
    }) => voiceSend(method, path, body),
    onSuccess: (_, input) => {
      toast.add({ type: 'success', title: input.done });
      for (const path of paths) void queryClient.invalidateQueries({ queryKey: ['voice', path] });
    },
    onError: (error) =>
      toast.add({ type: 'error', title: 'Not saved', description: voiceErrorMessage(error) }),
  });
}

function Loading() {
  return <Skeleton className="h-64 w-full" />;
}

function Failed({ onRetry, reference }: { onRetry: () => void; reference: string }) {
  return (
    <ErrorState title="The calling server did not answer" reference={reference} onRetry={onRetry} />
  );
}

// ------------------------------------------------------------------ overview

function Overview() {
  const billing = useVoice<BillingSummary>('billing', 30_000);
  const me = useVoice<Me>('me');
  const usage = billing.data?.this_month.by_kind ?? [];
  return (
    <div className="space-y-5">
      {billing.isError ? (
        <Failed reference="GDM-VOICE-BILLING" onRetry={() => void billing.refetch()} />
      ) : billing.isPending ? (
        <Skeleton className="h-24" />
      ) : (
        <KpiGrid
          metrics={[
            {
              label: billing.data.mode === 'prepaid' ? 'Calling balance' : 'Balance owed',
              value: inr(billing.data.balance),
              helper: billing.data.low ? 'Balance is low' : undefined,
            },
            { label: 'Held for live calls', value: inr(billing.data.held) },
            {
              label: 'Charged calls this month',
              value: String(billing.data.this_month.charged_calls),
            },
            { label: 'Spend this month', value: inr(billing.data.this_month.total) },
          ]}
        />
      )}
      {me.data ? (
        <div className="flex flex-wrap gap-2 text-xs">
          <Badge variant={me.data.org.features.staff_calling ? 'success' : 'secondary'}>
            Staff calling {me.data.org.features.staff_calling ? 'on' : 'off'}
          </Badge>
          <Badge variant={me.data.org.features.ivr ? 'success' : 'secondary'}>
            IVR {me.data.org.features.ivr ? 'on' : 'off'}
          </Badge>
          <Badge variant={me.data.org.features.ai ? 'success' : 'secondary'}>
            AI agents {me.data.org.features.ai ? 'on' : 'off'}
          </Badge>
          <Badge variant="outline">Up to {me.data.org.max_concurrent_calls} calls at once</Badge>
        </div>
      ) : null}
      <VoiceLiveBoard />
      <SectionCard title="Spend by call type" description="This month, GST included">
        {usage.some((kind) => kind.amount > 0) ? (
          <EChart
            kind="donut"
            data={usage.map((kind) => ({ name: kind.label, value: kind.amount }))}
            className="h-[260px]"
          />
        ) : (
          <EmptyState bare title="No charged calls this month" />
        )}
      </SectionCard>
    </div>
  );
}

// ------------------------------------------------------------------ numbers

function NumbersTab({ targets }: { targets: Targets }) {
  const numbers = useVoice<{ numbers: PhoneNumber[] }>('numbers');
  const write = useVoiceWrite(['numbers']);
  const [editing, setEditing] = useState<PhoneNumber | null>(null);
  const [label, setLabel] = useState('');
  const [route, setRoute] = useState<IvrAction | null>(null);
  if (numbers.isPending) return <Loading />;
  if (numbers.isError)
    return <Failed reference="GDM-VOICE-NUMBERS" onRetry={() => void numbers.refetch()} />;
  return (
    <SectionCard
      title="Phone numbers"
      description="Numbers are added to your dealership by Go Digital. Choose where each one's incoming calls go."
      flush
    >
      {numbers.data.numbers.length ? (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Number</TableHead>
              <TableHead>Label</TableHead>
              <TableHead>Incoming calls go to</TableHead>
              <TableHead>Updated</TableHead>
              <TableHead className="w-12" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {numbers.data.numbers.map((number) => (
              <TableRow key={number.id}>
                <TableCell className="font-medium tabular-nums">{number.number}</TableCell>
                <TableCell>{number.label || '—'}</TableCell>
                <TableCell className={number.route ? '' : 'text-muted-foreground'}>
                  {describeAction(number.route, targets)}
                </TableCell>
                <TableCell>{when(number.updated_at)}</TableCell>
                <TableCell>
                  <Button
                    size="icon"
                    variant="ghost"
                    aria-label={`Edit ${number.number}`}
                    onClick={() => {
                      setEditing(number);
                      setLabel(number.label);
                      setRoute(number.route);
                    }}
                  >
                    <Pencil className="size-3.5" />
                  </Button>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      ) : (
        <EmptyState bare title="No numbers yet" description="Ask Go Digital to add a number." />
      )}
      <Dialog open={Boolean(editing)} onOpenChange={(open) => !open && setEditing(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{editing?.number}</DialogTitle>
            <DialogDescription>Where calls to this number go.</DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="voice-number-label">Label</Label>
              <Input
                id="voice-number-label"
                value={label}
                maxLength={100}
                onChange={(event) => setLabel(event.target.value)}
              />
            </div>
            <div className="space-y-2">
              <Label>Incoming calls go to</Label>
              <RoutePicker value={route} onChange={setRoute} targets={targets} allowNone />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setEditing(null)}>
              Cancel
            </Button>
            <Button
              disabled={write.isPending}
              onClick={() =>
                editing &&
                write.mutate(
                  {
                    method: 'PUT',
                    path: `numbers/${editing.id}`,
                    body: { label: label.trim(), route },
                    done: 'Number saved',
                  },
                  { onSuccess: () => setEditing(null) },
                )
              }
            >
              Save
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </SectionCard>
  );
}

// ------------------------------------------------------------------ teams

type TeamDraft = {
  name: string;
  strategy: Team['strategy'];
  offer_secs: number;
  phone_ring_secs: number;
  max_wait_secs: number;
  direct_ring: boolean;
  fallback: IvrAction | null;
  member_ids: string[];
};

const emptyTeam: TeamDraft = {
  name: '',
  strategy: 'least_calls',
  offer_secs: 5,
  phone_ring_secs: 20,
  max_wait_secs: 90,
  direct_ring: false,
  fallback: { type: 'voicemail' },
  member_ids: [],
};

const strategyLabel: Record<Team['strategy'], string> = {
  least_calls: 'One at a time, fewest calls today first',
  ring_all: 'Everyone at once, first to accept',
};

function NumberField({
  id,
  label,
  value,
  min,
  max,
  onChange,
}: {
  id: string;
  label: string;
  value: number;
  min: number;
  max: number;
  onChange: (value: number) => void;
}) {
  return (
    <div className="space-y-2">
      <Label htmlFor={id}>{label}</Label>
      <Input
        id={id}
        type="number"
        min={min}
        max={max}
        value={value}
        onChange={(event) => onChange(Number(event.target.value))}
      />
    </div>
  );
}

function TeamsTab({ targets }: { targets: Targets }) {
  const teams = useVoice<{ teams: Team[] }>('teams');
  const users = useVoice<{ users: User[] }>('users');
  const write = useVoiceWrite(['teams', 'numbers']);
  const [editing, setEditing] = useState<Team | 'new' | null>(null);
  const [deleting, setDeleting] = useState<Team | null>(null);
  const [draft, setDraft] = useState<TeamDraft>(emptyTeam);
  const staff = (users.data?.users ?? []).filter((user) => user.active && user.role === 'staff');
  const set = <K extends keyof TeamDraft>(key: K, value: TeamDraft[K]) =>
    setDraft((current) => ({ ...current, [key]: value }));

  function open(team: Team | 'new') {
    setEditing(team);
    setDraft(
      team === 'new'
        ? emptyTeam
        : {
            name: team.name,
            strategy: team.strategy,
            offer_secs: team.offer_secs,
            phone_ring_secs: team.phone_ring_secs,
            max_wait_secs: team.max_wait_secs,
            direct_ring: team.direct_ring,
            fallback: team.fallback,
            member_ids: team.members.map((member) => member.id),
          },
    );
  }

  if (teams.isPending) return <Loading />;
  if (teams.isError)
    return <Failed reference="GDM-VOICE-TEAMS" onRetry={() => void teams.refetch()} />;
  return (
    <SectionCard
      title="Call teams"
      description="The people who answer incoming calls routed to a team."
      action={
        <Button size="sm" onClick={() => open('new')}>
          <Plus className="size-3.5" /> New team
        </Button>
      }
      flush
    >
      {teams.data.teams.length ? (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Team</TableHead>
              <TableHead>Rings</TableHead>
              <TableHead>Members</TableHead>
              <TableHead>If nobody answers</TableHead>
              <TableHead className="w-24" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {teams.data.teams.map((team) => (
              <TableRow key={team.id}>
                <TableCell className="font-medium">{team.name}</TableCell>
                <TableCell>{strategyLabel[team.strategy]}</TableCell>
                <TableCell>
                  {team.members.length
                    ? team.members.map((member) => member.name).join(', ')
                    : 'Nobody yet'}
                </TableCell>
                <TableCell>{describeAction(team.fallback, targets)}</TableCell>
                <TableCell className="text-right whitespace-nowrap">
                  <Button
                    size="icon"
                    variant="ghost"
                    aria-label={`Edit ${team.name}`}
                    onClick={() => open(team)}
                  >
                    <Pencil className="size-3.5" />
                  </Button>
                  <Button
                    size="icon"
                    variant="ghost"
                    aria-label={`Delete ${team.name}`}
                    onClick={() => setDeleting(team)}
                  >
                    <Trash2 className="size-3.5" />
                  </Button>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      ) : (
        <EmptyState
          bare
          title="No call teams yet"
          description="Create one, then route a number to it."
        />
      )}

      <Dialog open={Boolean(editing)} onOpenChange={(value) => !value && setEditing(null)}>
        <DialogContent size="lg">
          <DialogHeader>
            <DialogTitle>{editing === 'new' ? 'New call team' : 'Edit call team'}</DialogTitle>
            <DialogDescription>
              Members take calls from the calling desk and their mobile rings.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-2 sm:col-span-2">
              <Label htmlFor="voice-team-name">Name</Label>
              <Input
                id="voice-team-name"
                value={draft.name}
                maxLength={100}
                onChange={(event) => set('name', event.target.value)}
              />
            </div>
            <div className="space-y-2 sm:col-span-2">
              <Label>How calls ring</Label>
              <Select
                value={draft.strategy}
                onValueChange={(value) => set('strategy', value as Team['strategy'])}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {Object.entries(strategyLabel).map(([value, text]) => (
                    <SelectItem key={value} value={value}>
                      {text}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <NumberField
              id="voice-team-offer"
              label="Seconds to accept on screen"
              value={draft.offer_secs}
              min={3}
              max={60}
              onChange={(value) => set('offer_secs', value)}
            />
            <NumberField
              id="voice-team-ring"
              label="Seconds the mobile rings"
              value={draft.phone_ring_secs}
              min={10}
              max={60}
              onChange={(value) => set('phone_ring_secs', value)}
            />
            <NumberField
              id="voice-team-wait"
              label="Most seconds a caller waits"
              value={draft.max_wait_secs}
              min={10}
              max={600}
              onChange={(value) => set('max_wait_secs', value)}
            />
            <div className="flex items-center justify-between gap-3 rounded-md border p-3">
              <Label htmlFor="voice-team-direct">Ring mobiles without the desk</Label>
              <Switch
                id="voice-team-direct"
                checked={draft.direct_ring}
                onCheckedChange={(value: boolean) => set('direct_ring', value)}
              />
            </div>
            <div className="space-y-2 sm:col-span-2">
              <Label>If nobody answers</Label>
              <RoutePicker
                value={draft.fallback}
                onChange={(value) => set('fallback', value)}
                targets={{ ...targets, teams: [] }}
              />
            </div>
            <div className="space-y-2 sm:col-span-2">
              <Label>Members</Label>
              <div className="max-h-48 space-y-1 overflow-y-auto rounded-md border p-2">
                {staff.length ? (
                  staff.map((person) => (
                    <label key={person.id} className="flex items-center gap-2 text-sm">
                      <input
                        type="checkbox"
                        checked={draft.member_ids.includes(person.id)}
                        onChange={(event) =>
                          set(
                            'member_ids',
                            event.target.checked
                              ? [...draft.member_ids, person.id]
                              : draft.member_ids.filter((id) => id !== person.id),
                          )
                        }
                      />
                      {person.display_name}
                      {!person.phone ? (
                        <span className="text-xs text-amber-700">no mobile number</span>
                      ) : null}
                    </label>
                  ))
                ) : (
                  <p className="text-xs text-muted-foreground">
                    No Telecallers or Sales Consultants yet.
                  </p>
                )}
              </div>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setEditing(null)}>
              Cancel
            </Button>
            <Button
              disabled={write.isPending || !draft.name.trim()}
              onClick={() =>
                write.mutate(
                  {
                    method: editing === 'new' ? 'POST' : 'PUT',
                    path: editing === 'new' || !editing ? 'teams' : `teams/${editing.id}`,
                    body: {
                      ...draft,
                      name: draft.name.trim(),
                      fallback: draft.fallback ?? { type: 'hangup' },
                    },
                    done: editing === 'new' ? 'Team created' : 'Team saved',
                  },
                  { onSuccess: () => setEditing(null) },
                )
              }
            >
              Save
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={Boolean(deleting)} onOpenChange={(value) => !value && setDeleting(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete {deleting?.name}?</DialogTitle>
            <DialogDescription>
              Numbers and menus that send calls to this team stop ringing it.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDeleting(null)}>
              Keep it
            </Button>
            <Button
              variant="destructive"
              disabled={write.isPending}
              onClick={() =>
                deleting &&
                write.mutate(
                  { method: 'DELETE', path: `teams/${deleting.id}`, done: 'Team deleted' },
                  { onSuccess: () => setDeleting(null) },
                )
              }
            >
              Delete
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </SectionCard>
  );
}

// ------------------------------------------------------------------ read lists

function MenusTab({ targets }: { targets: Targets }) {
  const menus = useVoice<{ menus: IvrMenu[] }>('ivr-menus');
  if (menus.isPending) return <Loading />;
  if (menus.isError)
    return <Failed reference="GDM-VOICE-MENUS" onRetry={() => void menus.refetch()} />;
  return (
    <SectionCard title="IVR menus" description="Press-a-key menus callers hear." flush>
      {menus.data.menus.length ? (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Menu</TableHead>
              <TableHead>Language</TableHead>
              <TableHead>Keys</TableHead>
              <TableHead>No key pressed</TableHead>
              <TableHead>Updated</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {menus.data.menus.map((menu) => (
              <TableRow key={menu.id}>
                <TableCell className="font-medium">{menu.name}</TableCell>
                <TableCell>{menu.language}</TableCell>
                <TableCell>
                  {menu.options
                    .map(
                      (option) =>
                        `${option.digit}: ${option.label || describeAction(option.action, targets)}`,
                    )
                    .join(' · ') || '—'}
                </TableCell>
                <TableCell>{describeAction(menu.no_input, targets)}</TableCell>
                <TableCell>{when(menu.updated_at)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      ) : (
        <EmptyState bare title="No IVR menus yet" />
      )}
    </SectionCard>
  );
}

function AgentsTab() {
  const agents = useVoice<{ agents: Agent[] }>('agents');
  if (agents.isPending) return <Loading />;
  if (agents.isError)
    return <Failed reference="GDM-VOICE-AGENTS" onRetry={() => void agents.refetch()} />;
  return (
    <SectionCard title="AI agents" description="Voice agents that answer or place calls." flush>
      {agents.data.agents.length ? (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Agent</TableHead>
              <TableHead>Language</TableHead>
              <TableHead>Voice</TableHead>
              <TableHead>Booking</TableHead>
              <TableHead className="text-right">Calls</TableHead>
              <TableHead className="text-right">Charged</TableHead>
              <TableHead className="text-right">Review score</TableHead>
              <TableHead className="text-right">Lessons to review</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {agents.data.agents.map((agent) => (
              <TableRow key={agent.id}>
                <TableCell>
                  <div className="font-medium">{agent.name}</div>
                  <div className="text-xs text-muted-foreground">{agent.description}</div>
                </TableCell>
                <TableCell>{agent.language}</TableCell>
                <TableCell>
                  {agent.voice && agent.tts_model ? (
                    <span className="capitalize">{agent.voice}</span>
                  ) : (
                    <span className="text-muted-foreground">Each language&apos;s own</span>
                  )}
                </TableCell>
                <TableCell>{agent.booking ? 'Yes' : 'No'}</TableCell>
                <TableCell className="text-right tabular-nums">{agent.calls ?? 0}</TableCell>
                <TableCell className="text-right tabular-nums">
                  {inr(agent.calls_charged_inr ?? 0)}
                </TableCell>
                <TableCell className="text-right tabular-nums">
                  {agent.avg_review_score?.toFixed(1) ?? '—'}
                </TableCell>
                <TableCell className="text-right tabular-nums">
                  {agent.suggested_lessons ?? 0}
                  {agent.ai_edits ? (
                    <div className="text-xs text-muted-foreground">
                      {agent.ai_edits} AI {agent.ai_edits === 1 ? 'edit' : 'edits'}
                    </div>
                  ) : null}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      ) : (
        <EmptyState bare title="No AI agents yet" />
      )}
    </SectionCard>
  );
}

/** How long a recording link keeps working; 0 turns links off (and ends shared ones). */
function RecordingLinkSetting() {
  const sharing = useVoice<SharingSettings>('settings/sharing');
  const write = useVoiceWrite(['settings/sharing']);
  const [hours, setHours] = useState<string | null>(null);
  if (!sharing.data) return null;
  const current = hours ?? String(sharing.data.recording_link_hours);
  const parsed = Number(current);
  const valid = Number.isInteger(parsed) && parsed >= 0 && parsed <= sharing.data.max_hours;
  return (
    <SectionCard
      title="Recording links"
      description="A copied recording link opens without signing in. Shortening this also ends links already shared; 0 turns links off."
    >
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (!valid) return;
          write.mutate(
            {
              method: 'PUT',
              path: 'settings/sharing',
              body: { recording_link_hours: parsed },
              done: parsed === 0 ? 'Recording links turned off' : 'Recording link lifetime saved',
            },
            { onSuccess: () => setHours(null) },
          );
        }}
      >
        <div className="grid gap-1.5">
          <Label htmlFor="recording-link-hours">Links work for (hours)</Label>
          <Input
            id="recording-link-hours"
            type="number"
            min={0}
            max={sharing.data.max_hours}
            className="w-32"
            value={current}
            onChange={(event) => setHours(event.target.value)}
          />
        </div>
        <Button
          type="submit"
          variant="outline"
          disabled={!valid || write.isPending || hours === null}
        >
          Save
        </Button>
        {!valid ? (
          <p className="text-xs text-destructive">Between 0 and {sharing.data.max_hours} hours.</p>
        ) : null}
      </form>
    </SectionCard>
  );
}

function CallsTab() {
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [openCall, setOpenCall] = useState<string | null>(null);
  const calls = useVoice<CallList>(
    `calls?limit=${pageSize}&offset=${(page - 1) * pageSize}`,
    15_000,
  );
  if (calls.isPending) return <Loading />;
  if (calls.isError)
    return <Failed reference="GDM-VOICE-CALLS" onRetry={() => void calls.refetch()} />;
  return (
    <div className="space-y-5">
      <SectionCard
        title="Calls"
        description="Every call through the dealership's numbers. Open a call for its transcript and recording."
        flush
      >
        {calls.data.calls.length ? (
          <>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>When</TableHead>
                  <TableHead>Customer</TableHead>
                  <TableHead>Direction</TableHead>
                  <TableHead>Handled by</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Caller</TableHead>
                  <TableHead className="text-right">Length</TableHead>
                  <TableHead className="text-right">Credits</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {calls.data.calls.map((call) => {
                  const status = callStatus[call.status] ?? {
                    label: call.status,
                    variant: 'secondary' as const,
                  };
                  return (
                    <TableRow
                      key={call.call_id}
                      className="cursor-pointer"
                      tabIndex={0}
                      onClick={() => setOpenCall(call.call_id)}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') setOpenCall(call.call_id);
                      }}
                    >
                      <TableCell>{when(call.created_at)}</TableCell>
                      <TableCell>
                        <div className="font-medium">{call.lead_name || call.to}</div>
                        <div className="text-xs text-muted-foreground">{call.to}</div>
                      </TableCell>
                      <TableCell>
                        {call.direction === 'inbound' ? 'Incoming' : 'Outgoing'}
                      </TableCell>
                      <TableCell>
                        {handledByLabel[call.handled_by]}
                        {call.staff_name ? ` · ${call.staff_name}` : ''}
                        {call.agent_name ? ` · ${call.agent_name}` : ''}
                      </TableCell>
                      <TableCell>
                        <Badge variant={status.variant}>{status.label}</Badge>
                      </TableCell>
                      <TableCell>
                        <CallerStars
                          rating={call.caller_rating}
                          reason={call.caller_rating_reason}
                        />
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {duration(call.duration_secs)}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {call.charge_pending
                          ? 'Pending'
                          : (call.charge?.toLocaleString('en-IN') ?? '—')}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
            <TablePagination
              page={page}
              pageSize={pageSize}
              total={calls.data.total}
              onPageChange={setPage}
              onPageSizeChange={(size) => {
                setPageSize(size);
                setPage(1);
              }}
            />
          </>
        ) : (
          <EmptyState bare title="No calls yet" />
        )}
      </SectionCard>
      <RecordingLinkSetting />
      {openCall ? <VoiceCallSheet callId={openCall} onClose={() => setOpenCall(null)} /> : null}
    </div>
  );
}

// ------------------------------------------------------------------ page

const viewLabel: Record<View, string> = {
  overview: 'Overview',
  numbers: 'Numbers',
  teams: 'Call teams',
  menus: 'IVR menus',
  agents: 'AI agents',
  knowledge: 'Knowledge',
  calls: 'Calls',
};

export function CallingWorkspace({ spec }: { spec: PageSpec }) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const requested = searchParams.get('view');
  const view: View = views.includes(requested as View) ? (requested as View) : 'overview';
  const menus = useVoice<{ menus: IvrMenu[] }>('ivr-menus');
  const teams = useVoice<{ teams: Team[] }>('teams');
  const agents = useVoice<{ agents: Agent[] }>('agents');
  const targets: Targets = {
    menus: menus.data?.menus ?? [],
    teams: teams.data?.teams ?? [],
    agents: agents.data?.agents ?? [],
  };

  function select(next: string) {
    const params = new URLSearchParams(searchParams.toString());
    if (next === 'overview') params.delete('view');
    else params.set('view', next);
    const query = params.toString();
    router.replace(query ? `${pathname}?${query}` : pathname, { scroll: false });
  }

  return (
    <PageShell>
      <PageHeader
        spec={spec}
        description="Numbers, where incoming calls go, call teams, IVR menus and AI agents, on the dealership's own calling server."
      />
      <Tabs value={view} onValueChange={select}>
        <TabsList>
          {views.map((value) => (
            <TabsTrigger key={value} value={value}>
              {viewLabel[value]}
            </TabsTrigger>
          ))}
        </TabsList>
        <TabsContent value="overview" className="mt-4">
          {view === 'overview' ? <Overview /> : null}
        </TabsContent>
        <TabsContent value="numbers" className="mt-4">
          {view === 'numbers' ? <NumbersTab targets={targets} /> : null}
        </TabsContent>
        <TabsContent value="teams" className="mt-4">
          {view === 'teams' ? <TeamsTab targets={targets} /> : null}
        </TabsContent>
        <TabsContent value="menus" className="mt-4">
          {view === 'menus' ? <MenusTab targets={targets} /> : null}
        </TabsContent>
        <TabsContent value="agents" className="mt-4">
          {view === 'agents' ? <AgentsTab /> : null}
        </TabsContent>
        <TabsContent value="knowledge" className="mt-4">
          {view === 'knowledge' ? <KnowledgeWorkspace /> : null}
        </TabsContent>
        <TabsContent value="calls" className="mt-4">
          {view === 'calls' ? <CallsTab /> : null}
        </TabsContent>
      </Tabs>
    </PageShell>
  );
}
