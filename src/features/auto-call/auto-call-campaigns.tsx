'use client';

import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Megaphone, Pause, Play, Plus, X } from 'lucide-react';
import { useState } from 'react';
import { EmptyState } from '@/components/shared/page-states';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { DatePickerInput } from '@/components/ui/date-picker-input';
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
import { Progress } from '@/components/ui/progress';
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
import { toast } from '@/components/ui/toast';
import { formatDate } from '@/lib/format';
import { canonicalLeadSourceSchema } from '@/lib/validation/lead';
import {
  autoCallCampaignsKey,
  autoCallErrorMessage,
  campaignTemperatures,
  fetchAutoCallCampaigns,
  fetchCampaignBranches,
  pausedReasonLabels,
  previewAutoCallCampaign,
  setAutoCallCampaignStatus,
  startAutoCallCampaign,
  type AutoCallCampaign,
  type CampaignFilters,
} from './auto-call-api';

const stages = [
  'New',
  'Contacted',
  'Qualified',
  'Appointment Scheduled',
  'Transferred to Sales',
  'Lost',
] as const;
type Stage = (typeof stages)[number];
type Temperature = (typeof campaignTemperatures)[number];

const temperatureLabel: Record<Temperature, string> = { HOT: 'Hot', WARM: 'Warm', COLD: 'Cold' };

const statusBadge: Record<
  AutoCallCampaign['status'],
  { label: string; variant: 'success' | 'warning' | 'secondary' | 'info' }
> = {
  RUNNING: { label: 'Running', variant: 'success' },
  PAUSED: { label: 'Paused', variant: 'warning' },
  COMPLETED: { label: 'Completed', variant: 'info' },
  CANCELLED: { label: 'Cancelled', variant: 'secondary' },
};

const toggle = <T,>(list: T[], value: T) =>
  list.includes(value) ? list.filter((entry) => entry !== value) : [...list, value];

function Chips<T extends string>({
  options,
  selected,
  label,
  onChange,
}: {
  options: readonly T[];
  selected: T[];
  label: (value: T) => string;
  onChange: (next: T[]) => void;
}) {
  return (
    <div className="flex flex-wrap gap-1.5">
      {options.map((option) => (
        <Button
          key={option}
          type="button"
          size="sm"
          variant={selected.includes(option) ? 'default' : 'outline'}
          aria-pressed={selected.includes(option)}
          onClick={() => onChange(toggle(selected, option))}
        >
          {label(option)}
        </Button>
      ))}
    </div>
  );
}

/** The filters as the server takes them: an empty choice means "any". */
function toFilters(form: {
  branchId: string;
  stages: Stage[];
  temperatures: Temperature[];
  sources: string[];
  from: string;
  to: string;
  uncontactedOnly: boolean;
}): CampaignFilters {
  const filters: CampaignFilters = {};
  if (form.branchId !== 'all') filters.branch_ids = [form.branchId];
  if (form.stages.length) filters.lifecycle = form.stages;
  if (form.temperatures.length) filters.temperatures = form.temperatures;
  if (form.sources.length) filters.sources = form.sources;
  if (form.from) filters.created_from = form.from;
  if (form.to) filters.created_to = form.to;
  if (form.uncontactedOnly) filters.uncontacted_only = true;
  return filters;
}

function StartCampaignDialog({ onClose }: { onClose: () => void }) {
  const queryClient = useQueryClient();
  const [name, setName] = useState('');
  const [branchId, setBranchId] = useState('all');
  const [stageChoice, setStageChoice] = useState<Stage[]>(['New', 'Contacted']);
  const [temperatures, setTemperatures] = useState<Temperature[]>([]);
  const [sources, setSources] = useState<string[]>([]);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [uncontactedOnly, setUncontactedOnly] = useState(false);
  const [maxParallel, setMaxParallel] = useState('3');
  const [maxAttempts, setMaxAttempts] = useState('2');

  const filters = toFilters({
    branchId,
    stages: stageChoice,
    temperatures,
    sources,
    from,
    to,
    uncontactedOnly,
  });
  const datesValid = !from || !to || from <= to;
  const branches = useQuery({
    queryKey: ['auto-call-campaign-branches'],
    queryFn: ({ signal }) => fetchCampaignBranches(signal),
    staleTime: 5 * 60_000,
  });
  const preview = useQuery({
    queryKey: ['auto-call-campaign-preview', filters],
    queryFn: ({ signal }) => previewAutoCallCampaign(filters, signal),
    enabled: datesValid,
    placeholderData: keepPreviousData,
  });
  const start = useMutation({
    meta: { toast: false },
    mutationFn: () =>
      startAutoCallCampaign({
        name,
        filters,
        maxParallel: Number(maxParallel),
        maxAttempts: Number(maxAttempts),
      }),
    onSuccess: (campaign) => {
      void queryClient.invalidateQueries({ queryKey: autoCallCampaignsKey });
      toast.add({
        type: 'success',
        title: `Campaign started with ${campaign.total_leads.toLocaleString('en-IN')} leads`,
      });
      onClose();
    },
    onError: (error) =>
      toast.add({
        type: 'error',
        title: 'Campaign not started',
        description: autoCallErrorMessage(error, 'Try again.'),
      }),
  });
  const matching = preview.data?.matching ?? 0;

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>New AI call campaign</DialogTitle>
          <DialogDescription>
            The AI agent calls the leads you pick with the saved AI call script, hot leads first.
            Do-not-contact (dormant) leads are never called. Answers become suggestions the lead
            owner reviews.
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-4">
          <div className="grid gap-1.5">
            <Label htmlFor="campaign-name">Name</Label>
            <Input
              id="campaign-name"
              value={name}
              maxLength={80}
              placeholder="November service offer"
              onChange={(event) => setName(event.target.value)}
            />
          </div>
          <div className="grid gap-1.5">
            <Label>Branch</Label>
            <Select value={branchId} onValueChange={setBranchId}>
              <SelectTrigger aria-label="Branch">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All branches</SelectItem>
                {(branches.data ?? []).map((branch) => (
                  <SelectItem key={branch.id} value={branch.id}>
                    {branch.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="grid gap-1.5">
            <Label>Stage (none picked: every stage except Lost)</Label>
            <Chips
              options={stages}
              selected={stageChoice}
              label={(stage) => stage}
              onChange={setStageChoice}
            />
          </div>
          <div className="grid gap-1.5">
            <Label>Temperature (none picked: any)</Label>
            <Chips
              options={campaignTemperatures}
              selected={temperatures}
              label={(value) => temperatureLabel[value]}
              onChange={setTemperatures}
            />
          </div>
          <div className="grid gap-1.5">
            <Label>Source (none picked: any)</Label>
            <Chips
              options={canonicalLeadSourceSchema.options}
              selected={sources}
              label={(source) => source}
              onChange={setSources}
            />
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="grid gap-1.5">
              <Label htmlFor="campaign-from">Enquiry from</Label>
              <DatePickerInput
                id="campaign-from"
                value={from}
                max={to || undefined}
                onChange={setFrom}
                placeholder="Select start date"
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="campaign-to">Enquiry to</Label>
              <DatePickerInput
                id="campaign-to"
                value={to}
                min={from || undefined}
                onChange={setTo}
                placeholder="Select end date"
              />
            </div>
          </div>
          {!datesValid ? (
            <p className="text-xs text-destructive">The start date is after the end date.</p>
          ) : null}
          <div className="flex items-center gap-2">
            <Switch
              id="campaign-uncontacted"
              checked={uncontactedOnly}
              onCheckedChange={setUncontactedOnly}
            />
            <Label htmlFor="campaign-uncontacted">Only leads nobody has contacted yet</Label>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="grid gap-1.5">
              <Label>Calls at once</Label>
              <Select value={maxParallel} onValueChange={setMaxParallel}>
                <SelectTrigger aria-label="Calls at once">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {[1, 2, 3, 5, 10].map((value) => (
                    <SelectItem key={value} value={String(value)}>
                      {value}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="grid gap-1.5">
              <Label>Tries when nobody answers</Label>
              <Select value={maxAttempts} onValueChange={setMaxAttempts}>
                <SelectTrigger aria-label="Tries when nobody answers">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {[1, 2, 3].map((value) => (
                    <SelectItem key={value} value={String(value)}>
                      {value}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
          <Alert>
            <AlertDescription>
              {preview.isPending ? (
                'Counting leads…'
              ) : preview.isError ? (
                autoCallErrorMessage(preview.error, 'The leads could not be counted.')
              ) : (
                <>
                  <span className="font-medium">
                    {matching.toLocaleString('en-IN')}
                    {preview.data.capped ? '+' : ''} leads
                  </span>{' '}
                  match: {preview.data.hot} hot, {preview.data.warm} warm, {preview.data.cold} cold,{' '}
                  {preview.data.unrated} not rated.
                  {preview.data.capped ? ' A campaign takes the oldest 5,000.' : ''}
                </>
              )}
            </AlertDescription>
          </Alert>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button
            disabled={!name.trim() || !datesValid || matching === 0 || start.isPending}
            onClick={() => start.mutate()}
          >
            Start campaign
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Auto call → Campaigns: AI agent calls to leads an admin picked by filter. */
export function AutoCallCampaigns({ scriptReady }: { scriptReady: boolean }) {
  const queryClient = useQueryClient();
  const [starting, setStarting] = useState(false);
  const [cancelling, setCancelling] = useState<AutoCallCampaign | null>(null);
  const campaigns = useQuery({
    queryKey: autoCallCampaignsKey,
    queryFn: ({ signal }) => fetchAutoCallCampaigns(signal),
    // Progress moves only while a campaign runs.
    refetchInterval: (query) =>
      query.state.data?.some((campaign) => campaign.status === 'RUNNING') ? 15_000 : false,
  });
  const change = useMutation({
    meta: { toast: false },
    mutationFn: (input: { id: string; action: 'PAUSE' | 'RESUME' | 'CANCEL' }) =>
      setAutoCallCampaignStatus(input.id, input.action),
    onSuccess: () => {
      setCancelling(null);
      void queryClient.invalidateQueries({ queryKey: autoCallCampaignsKey });
    },
    onError: (error) =>
      toast.add({
        type: 'error',
        title: 'Not changed',
        description: autoCallErrorMessage(error, 'Try again.'),
      }),
  });

  return (
    <section className="grid gap-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="flex items-center gap-2 text-sm font-semibold">
            <Megaphone className="size-4 text-primary" /> AI call campaigns
          </h3>
          <p className="text-xs text-muted-foreground">
            Call a chosen set of leads with the AI agent, beside each telecaller&apos;s own Auto
            call. Calls run within the calling hours above, 9 AM to 9 PM at most.
          </p>
        </div>
        <Button size="sm" disabled={!scriptReady} onClick={() => setStarting(true)}>
          <Plus className="size-4" /> New campaign
        </Button>
      </div>
      {!scriptReady ? (
        <p className="text-xs text-muted-foreground">
          Save the AI call script first; a campaign uses it.
        </p>
      ) : null}
      {campaigns.isPending ? (
        <Skeleton className="h-24" />
      ) : campaigns.isError ? (
        <Alert>
          <AlertDescription className="flex items-center gap-2">
            Campaigns could not be loaded.
            <Button size="sm" variant="outline" onClick={() => void campaigns.refetch()}>
              Retry
            </Button>
          </AlertDescription>
        </Alert>
      ) : campaigns.data.length ? (
        <div className="overflow-x-auto rounded-lg border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Campaign</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="min-w-40">Progress</TableHead>
                <TableHead className="text-right">Answered</TableHead>
                <TableHead className="text-right">No answer</TableHead>
                <TableHead className="text-right">Failed</TableHead>
                <TableHead className="text-right">Skipped</TableHead>
                <TableHead className="text-right">Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {campaigns.data.map((campaign) => {
                const badge = statusBadge[campaign.status];
                const finished = campaign.done + campaign.skipped;
                const percent = campaign.total_leads
                  ? Math.round((finished / campaign.total_leads) * 100)
                  : 0;
                const open = campaign.status === 'RUNNING' || campaign.status === 'PAUSED';
                return (
                  <TableRow key={campaign.id}>
                    <TableCell>
                      <div className="font-medium">{campaign.name}</div>
                      <div className="text-xs text-muted-foreground">
                        {campaign.created_by_name ?? 'Someone'}, {formatDate(campaign.created_at)} ·{' '}
                        {campaign.max_parallel} at once
                      </div>
                    </TableCell>
                    <TableCell>
                      <Badge variant={badge.variant}>{badge.label}</Badge>
                      {campaign.paused_reason && campaign.paused_reason !== 'PAUSED_BY_USER' ? (
                        <div className="mt-1 text-xs text-amber-700">
                          {pausedReasonLabels[campaign.paused_reason] ?? campaign.paused_reason}
                        </div>
                      ) : null}
                    </TableCell>
                    <TableCell>
                      <div className="grid gap-1">
                        <Progress value={percent} />
                        <span className="text-xs text-muted-foreground">
                          {finished.toLocaleString('en-IN')} of{' '}
                          {campaign.total_leads.toLocaleString('en-IN')}
                          {campaign.calling ? ` · ${campaign.calling} on a call` : ''}
                        </span>
                      </div>
                    </TableCell>
                    <TableCell className="text-right tabular-nums">{campaign.answered}</TableCell>
                    <TableCell className="text-right tabular-nums">{campaign.no_answer}</TableCell>
                    <TableCell className="text-right tabular-nums">{campaign.failed}</TableCell>
                    <TableCell className="text-right tabular-nums">{campaign.skipped}</TableCell>
                    <TableCell className="text-right">
                      {open ? (
                        <div className="flex justify-end gap-1">
                          {campaign.status === 'RUNNING' ? (
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={change.isPending}
                              onClick={() => change.mutate({ id: campaign.id, action: 'PAUSE' })}
                            >
                              <Pause className="size-4" /> Pause
                            </Button>
                          ) : (
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={change.isPending}
                              onClick={() => change.mutate({ id: campaign.id, action: 'RESUME' })}
                            >
                              <Play className="size-4" /> Resume
                            </Button>
                          )}
                          <Button
                            size="icon"
                            variant="ghost"
                            aria-label={`Cancel ${campaign.name}`}
                            onClick={() => setCancelling(campaign)}
                          >
                            <X className="size-4" />
                          </Button>
                        </div>
                      ) : null}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
      ) : (
        <EmptyState bare title="No campaigns yet" />
      )}
      {starting ? <StartCampaignDialog onClose={() => setStarting(false)} /> : null}
      <Dialog open={cancelling !== null} onOpenChange={(open) => !open && setCancelling(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Cancel {cancelling?.name}?</DialogTitle>
            <DialogDescription>
              Leads not called yet are not called. Calls already ringing finish. A cancelled
              campaign cannot be restarted.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setCancelling(null)}>
              Keep it
            </Button>
            <Button
              variant="destructive"
              disabled={change.isPending}
              onClick={() => cancelling && change.mutate({ id: cancelling.id, action: 'CANCEL' })}
            >
              Cancel campaign
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
