'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowDown, ArrowUp, FlaskConical, Pencil, Plus, Trash2 } from 'lucide-react';
import { ErrorState } from '@/components/shared/page-states';
import { SectionCard } from '@/components/shared/section-card';
import { Alert, AlertDescription } from '@/components/ui/alert';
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
import { toast } from '@/components/ui/toast';
import { leadSourceNames } from '@/config/lead-sources';
import { platformErrorText } from '@/features/platform/reason-dialog';
import {
  deleteRoutingRule,
  fetchLeadRouting,
  leadRoutingKey,
  moveRoutingRule,
  routeWaitingLeads,
  saveRoutingRule,
  setBranchDefaultTeam,
  testLeadRouting,
  type LeadRouting,
  type LeadRoutingRule,
  type LeadRoutingTest,
} from './lead-routing-api';

const any = 'any';
const errors = {
  INVALID_ROUTING_RULE: 'Give the rule a name and at least one condition.',
  ROUTING_TEAM_NOT_AVAILABLE: 'That team is not active, or it is outside your branches.',
  ROUTING_RULE_CHANGED: 'Someone else changed this rule. Close this and open it again.',
  ROUTING_RULE_NOT_FOUND: 'This rule was already removed.',
  TOO_MANY_ROUTING_RULES: 'A dealership can have at most 100 rules. Remove one first.',
  ALL_BRANCHES_REQUIRED:
    'Only an all-branches admin can change this, because it affects every branch.',
  BRANCH_NOT_IN_SCOPE: 'This branch is outside your access.',
};

function conditions(rule: LeadRoutingRule) {
  return [
    rule.source ? `Source is ${rule.source}` : null,
    rule.campaign_contains ? `Campaign has “${rule.campaign_contains}”` : null,
    rule.model_contains ? `Car has “${rule.model_contains}”` : null,
    rule.branch_name ? `Branch is ${rule.branch_name}` : null,
  ]
    .filter(Boolean)
    .join(' · ');
}

function Picker({
  id,
  label,
  value,
  options,
  disabled,
  placeholder,
  onChange,
}: {
  id: string;
  label: string;
  value: string;
  options: Array<{ value: string; label: string }>;
  disabled?: boolean;
  placeholder?: string;
  onChange: (value: string) => void;
}) {
  return (
    <div className="grid content-start gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Select value={value} onValueChange={onChange} disabled={disabled}>
        <SelectTrigger id={id} className="[&>span]:truncate">
          <SelectValue placeholder={placeholder} />
        </SelectTrigger>
        <SelectContent>
          {options.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

const sourceOptions = leadSourceNames.map((name) => ({ value: name, label: name }));

function teamOptions(routing: LeadRouting) {
  return routing.teams.map((team) => ({
    value: team.id,
    label: `${team.name} · ${routing.branches.find((branch) => branch.id === team.branch_id)?.name ?? ''}`,
  }));
}

function RuleDialog({
  routing,
  rule,
  onClose,
  onSaved,
}: {
  routing: LeadRouting;
  rule: LeadRoutingRule | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [name, setName] = useState(rule?.name ?? '');
  const [source, setSource] = useState(rule?.source ?? any);
  const [campaign, setCampaign] = useState(rule?.campaign_contains ?? '');
  const [model, setModel] = useState(rule?.model_contains ?? '');
  // A branch admin's rule always belongs to one of their branches.
  const [branch, setBranch] = useState(
    rule?.branch_id ?? (routing.all_branches ? any : (routing.branches[0]?.id ?? any)),
  );
  const [team, setTeam] = useState(rule?.team_id ?? '');
  const [active, setActive] = useState(rule?.active ?? true);
  const [requestId] = useState(() => crypto.randomUUID());
  const save = useMutation({
    meta: { toast: false },
    mutationFn: () =>
      saveRoutingRule(
        rule,
        {
          name: name.trim(),
          branch_id: branch === any ? null : branch,
          source: source === any ? null : source,
          campaign_contains: campaign.trim() || null,
          model_contains: model.trim() || null,
          team_id: team,
          active,
        },
        requestId,
      ),
    onSuccess: onSaved,
  });
  const ready =
    name.trim().length >= 2 &&
    team !== '' &&
    (source !== any || branch !== any || campaign.trim().length >= 2 || model.trim().length >= 2);
  return (
    <Dialog open onOpenChange={(open) => !open && !save.isPending && onClose()}>
      <DialogContent size="lg">
        <DialogHeader>
          <DialogTitle>{rule ? 'Edit routing rule' : 'Add routing rule'}</DialogTitle>
          <DialogDescription>
            A new lead that matches every condition you fill in goes to the team below.
          </DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-4 sm:grid-cols-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (ready) save.mutate();
          }}
        >
          <div className="grid gap-1.5 sm:col-span-2">
            <Label htmlFor="rule-name">Rule name</Label>
            <Input
              id="rule-name"
              value={name}
              maxLength={80}
              placeholder="Creta leads to Team Alpha"
              onChange={(event) => setName(event.target.value)}
            />
          </div>
          <Picker
            id="rule-source"
            label="Source"
            value={source}
            options={[{ value: any, label: 'Any source' }, ...sourceOptions]}
            onChange={setSource}
          />
          <Picker
            id="rule-branch"
            label="Branch the lead came to"
            value={branch}
            options={[
              ...(routing.all_branches ? [{ value: any, label: 'Any branch' }] : []),
              ...routing.branches.map((item) => ({ value: item.id, label: item.name })),
            ]}
            onChange={setBranch}
          />
          <div className="grid gap-1.5">
            <Label htmlFor="rule-campaign">Campaign name has</Label>
            <Input
              id="rule-campaign"
              value={campaign}
              maxLength={120}
              placeholder="Any campaign"
              onChange={(event) => setCampaign(event.target.value)}
            />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="rule-model">Car model has</Label>
            <Input
              id="rule-model"
              value={model}
              maxLength={120}
              placeholder="Any car"
              onChange={(event) => setModel(event.target.value)}
            />
          </div>
          <div className="sm:col-span-2">
            <Picker
              id="rule-team"
              label="Send the lead to"
              value={team}
              placeholder="Choose a team"
              options={teamOptions(routing)}
              onChange={setTeam}
            />
          </div>
          <label className="flex items-center gap-3 text-sm sm:col-span-2">
            <Switch checked={active} onCheckedChange={setActive} />
            Rule is on
          </label>
          {save.isError ? (
            <Alert variant="destructive" className="sm:col-span-2">
              <AlertDescription>{platformErrorText(save.error, errors)}</AlertDescription>
            </Alert>
          ) : null}
          <DialogFooter className="sm:col-span-2">
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={!ready || save.isPending}>
              {save.isPending ? 'Saving…' : 'Save rule'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function testResult(result: LeadRoutingTest) {
  if (!result.team_name)
    return 'No team would get this lead. Set a default team for the branch or add a rule.';
  const why =
    result.reason === 'RULE'
      ? `by the rule “${result.rule_name}”`
      : 'because its branch sends new leads there';
  const people =
    result.mode === 'MANUAL'
      ? 'The team assigns by hand, so it waits in their queue.'
      : result.people
        ? `${result.people} ${result.people === 1 ? 'telecaller is' : 'telecallers are'} free to take it.`
        : 'No telecaller there can take new leads now, so it waits in their queue.';
  return `Goes to ${result.team_name} (${result.branch_name}), ${why}. ${people}`;
}

function TestDialog({ routing, onClose }: { routing: LeadRouting; onClose: () => void }) {
  const [branch, setBranch] = useState(routing.branches[0]?.id ?? '');
  const [source, setSource] = useState<string>('Website');
  const [campaign, setCampaign] = useState('');
  const [model, setModel] = useState('');
  const test = useMutation({
    meta: { toast: false },
    mutationFn: () => testLeadRouting({ branchId: branch, source, campaign, model }),
  });
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent size="lg">
        <DialogHeader>
          <DialogTitle>Test routing</DialogTitle>
          <DialogDescription>
            Describe a lead to see which team would get it. Nothing is saved.
          </DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-4 sm:grid-cols-2"
          onSubmit={(event) => {
            event.preventDefault();
            test.mutate();
          }}
        >
          <Picker
            id="test-source"
            label="Source"
            value={source}
            options={sourceOptions}
            onChange={setSource}
          />
          <Picker
            id="test-branch"
            label="Branch"
            value={branch}
            options={routing.branches.map((item) => ({ value: item.id, label: item.name }))}
            onChange={setBranch}
          />
          <div className="grid gap-1.5">
            <Label htmlFor="test-campaign">Campaign (optional)</Label>
            <Input
              id="test-campaign"
              value={campaign}
              onChange={(event) => setCampaign(event.target.value)}
            />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="test-model">Car model (optional)</Label>
            <Input
              id="test-model"
              value={model}
              onChange={(event) => setModel(event.target.value)}
            />
          </div>
          {test.data ? (
            <Alert
              variant={test.data.team_name ? 'success' : 'destructive'}
              className="sm:col-span-2"
            >
              <AlertDescription>{testResult(test.data)}</AlertDescription>
            </Alert>
          ) : null}
          {test.isError ? (
            <Alert variant="destructive" className="sm:col-span-2">
              <AlertDescription>
                {platformErrorText(test.error, errors, 'The test did not run. Try again.')}
              </AlertDescription>
            </Alert>
          ) : null}
          <DialogFooter className="sm:col-span-2">
            <Button type="button" variant="outline" onClick={onClose}>
              Close
            </Button>
            <Button type="submit" disabled={!branch || test.isPending}>
              {test.isPending ? 'Checking…' : 'Test'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function RoutingBody({ routing }: { routing: LeadRouting }) {
  const client = useQueryClient();
  const refresh = () => client.invalidateQueries({ queryKey: leadRoutingKey });
  const [editing, setEditing] = useState<LeadRoutingRule | 'new' | null>(null);
  const [removing, setRemoving] = useState<LeadRoutingRule | null>(null);
  const [testing, setTesting] = useState(false);
  const [moved, setMoved] = useState(0);
  const onError = (error: unknown) =>
    toast.add({ type: 'error', title: platformErrorText(error, errors) });
  const settle = { meta: { toast: false }, onError, onSettled: refresh };
  const move = useMutation({
    ...settle,
    mutationFn: (input: { id: string; up: boolean }) => moveRoutingRule(input.id, input.up),
  });
  const remove = useMutation({ ...settle, mutationFn: deleteRoutingRule });
  const setDefault = useMutation({
    ...settle,
    mutationFn: (input: { branch: string; team: string | null }) =>
      setBranchDefaultTeam(input.branch, input.team),
    onSuccess: () => toast.add({ type: 'success', title: 'Default team saved' }),
  });
  const routeNow = useMutation({
    ...settle,
    mutationFn: () => routeWaitingLeads(setMoved),
    onSuccess: (total) =>
      toast.add({
        type: total ? 'success' : 'info',
        title: total
          ? `${total.toLocaleString('en-IN')} leads now have a team`
          : 'None of these leads could be routed',
        description: total ? undefined : 'Set a default team for their branch first.',
      }),
  });
  const canChange = (rule: LeadRoutingRule) => routing.all_branches || rule.branch_id !== null;
  return (
    <div className="grid gap-6">
      {routing.without_team > 0 ? (
        <Alert>
          <AlertDescription className="flex flex-wrap items-center justify-between gap-3">
            <span>
              {routing.without_team.toLocaleString('en-IN')} open{' '}
              {routing.without_team === 1 ? 'lead has' : 'leads have'} no team, so nobody is calling
              them.
            </span>
            <Button size="sm" disabled={routeNow.isPending} onClick={() => routeNow.mutate()}>
              {routeNow.isPending
                ? `Routing… ${moved.toLocaleString('en-IN')} done`
                : 'Route them now'}
            </Button>
          </AlertDescription>
        </Alert>
      ) : null}
      <section>
        <h3 className="text-sm font-semibold">1. Rules, checked from top to bottom</h3>
        <p className="text-sm text-muted-foreground">The first rule that matches wins.</p>
        {routing.rules.length ? (
          <ol className="mt-3 divide-y rounded-lg border">
            {routing.rules.map((rule, index) => (
              <li key={rule.id} className="flex flex-wrap items-center gap-3 px-3 py-2.5 text-sm">
                <span className="w-5 text-muted-foreground tabular-nums">{index + 1}</span>
                <div className="min-w-0 flex-1 basis-60">
                  <p className="font-medium">
                    {rule.name}
                    {rule.active ? null : (
                      <Badge variant="secondary" className="ml-2">
                        Off
                      </Badge>
                    )}
                    {rule.team_ready ? null : (
                      <Badge variant="destructive" className="ml-2">
                        Team not active
                      </Badge>
                    )}
                  </p>
                  <p className="text-xs text-muted-foreground">{conditions(rule)}</p>
                </div>
                <span className="min-w-0 text-sm">
                  {rule.team_name}
                  <span className="block text-xs text-muted-foreground">
                    {rule.team_branch_name}
                  </span>
                </span>
                <span className="flex">
                  {routing.all_branches ? (
                    <>
                      <Button
                        size="icon"
                        variant="ghost"
                        className="size-8"
                        aria-label={`Move ${rule.name} up`}
                        disabled={index === 0 || move.isPending}
                        onClick={() => move.mutate({ id: rule.id, up: true })}
                      >
                        <ArrowUp className="size-4" />
                      </Button>
                      <Button
                        size="icon"
                        variant="ghost"
                        className="size-8"
                        aria-label={`Move ${rule.name} down`}
                        disabled={index === routing.rules.length - 1 || move.isPending}
                        onClick={() => move.mutate({ id: rule.id, up: false })}
                      >
                        <ArrowDown className="size-4" />
                      </Button>
                    </>
                  ) : null}
                  {canChange(rule) ? (
                    <>
                      <Button
                        size="icon"
                        variant="ghost"
                        className="size-8"
                        aria-label={`Edit ${rule.name}`}
                        onClick={() => setEditing(rule)}
                      >
                        <Pencil className="size-4" />
                      </Button>
                      <Button
                        size="icon"
                        variant="ghost"
                        className="size-8 text-red-600"
                        aria-label={`Remove ${rule.name}`}
                        onClick={() => setRemoving(rule)}
                      >
                        <Trash2 className="size-4" />
                      </Button>
                    </>
                  ) : null}
                </span>
              </li>
            ))}
          </ol>
        ) : (
          <p className="mt-3 rounded-lg border border-dashed px-4 py-5 text-center text-sm text-muted-foreground">
            No rules yet. Leads go to the team below.
          </p>
        )}
        <div className="mt-3 flex flex-wrap gap-2">
          <Button size="sm" onClick={() => setEditing('new')}>
            <Plus className="size-4" /> Add rule
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={!routing.branches.length}
            onClick={() => setTesting(true)}
          >
            <FlaskConical className="size-4" /> Test
          </Button>
        </div>
      </section>
      <section>
        <h3 className="text-sm font-semibold">2. Otherwise, the branch&apos;s default team</h3>
        <p className="text-sm text-muted-foreground">
          A team chosen on the connection itself (for example a Meta form) is used before this.
        </p>
        <div className="mt-3 grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
          {routing.branches.map((branch) => {
            const teams = routing.teams.filter((team) => team.branch_id === branch.id);
            const automatic =
              !branch.default_team_id && branch.intake_team_id
                ? 'Automatic: its only team'
                : 'No default team';
            return (
              <div key={branch.id}>
                <Picker
                  id={`default-team-${branch.id}`}
                  label={branch.name}
                  value={branch.default_team_id ?? any}
                  disabled={setDefault.isPending || teams.length === 0}
                  options={[
                    { value: any, label: automatic },
                    ...teams.map((team) => ({ value: team.id, label: team.name })),
                  ]}
                  onChange={(value) =>
                    setDefault.mutate({ branch: branch.id, team: value === any ? null : value })
                  }
                />
                {branch.intake_team_id ? null : (
                  <p className="mt-1 text-xs text-amber-700">
                    {teams.length
                      ? 'New leads here have no team until you choose one.'
                      : 'This branch has no active team yet.'}
                  </p>
                )}
              </div>
            );
          })}
        </div>
      </section>
      {editing ? (
        <RuleDialog
          routing={routing}
          rule={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            toast.add({ type: 'success', title: 'Routing rule saved' });
            void refresh();
          }}
        />
      ) : null}
      {testing ? <TestDialog routing={routing} onClose={() => setTesting(false)} /> : null}
      <Dialog open={removing !== null} onOpenChange={(open) => !open && setRemoving(null)}>
        <DialogContent size="md">
          <DialogHeader>
            <DialogTitle>Remove “{removing?.name}”?</DialogTitle>
            <DialogDescription>
              New leads stop following this rule. Leads it already routed stay where they are.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setRemoving(null)}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              onClick={() => {
                if (removing) remove.mutate(removing.id);
                setRemoving(null);
              }}
            >
              Remove rule
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/** Lead & Assignment Settings: which team a new lead goes to. */
export function LeadRoutingCard() {
  const routing = useQuery({
    queryKey: leadRoutingKey,
    queryFn: ({ signal }) => fetchLeadRouting(signal),
  });
  return (
    <SectionCard
      title="Where new leads go"
      description="Every new lead gets a team: first by your rules, then by its branch. The team then gives it to a person."
    >
      {routing.isPending ? (
        <Skeleton className="h-48 w-full" />
      ) : routing.isError ? (
        <ErrorState
          title="Lead routing could not be loaded"
          description="Try again in a moment."
          onRetry={() => void routing.refetch()}
          retrying={routing.isFetching}
        />
      ) : (
        <RoutingBody routing={routing.data} />
      )}
    </SectionCard>
  );
}
