'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Pencil, Plus, Trash2, Workflow } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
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
import { toast } from '@/components/ui/toast';
import { useWorkspaceSession } from '@/components/providers/workspace-session-provider';
import { isVersionConflictCode } from '@/lib/supabase/version-conflict';
import {
  alertRuleEventLabel,
  alertRuleEvents,
  alertRuleSeverities,
  alertRulesKey,
  deleteAlertRule,
  fetchAlertRules,
  saveAlertRule,
  type AlertRule,
  type AlertRuleInput,
  type AlertRulesWorkspace,
} from './alert-rules-api';

const allBranches = 'ALL';

const severityVariant = {
  INFO: 'info',
  WARNING: 'warning',
  CRITICAL: 'destructive',
} as const;

function errorMessage(error: unknown) {
  const code = (error as { code?: unknown } | null)?.code;
  if (isVersionConflictCode(code))
    return 'Someone else changed this rule. The list has been refreshed; please try again.';
  const message = (error as { message?: unknown } | null)?.message;
  if (message === 'INVALID_ALERT_RULE')
    return 'Give the rule a name, an event and at least one recipient.';
  if (message === 'ALERT_RULE_PERMISSION_REQUIRED')
    return 'You do not have permission to manage notification rules.';
  return 'The rule could not be saved. Please try again in a moment.';
}

function emptyRule(branchId: string | null): AlertRuleInput {
  return {
    name: '',
    event_type: 'LEAD_CREATED',
    branch_id: branchId,
    severity: 'INFO',
    notify_owner: true,
    notify_owner_manager: false,
    recipient_role_keys: [],
    enabled: true,
  };
}

function recipientSummary(rule: AlertRule, roles: AlertRulesWorkspace['roles']) {
  const parts: string[] = [];
  if (rule.notify_owner) parts.push('Record owner');
  if (rule.notify_owner_manager) parts.push("Owner's Team Manager");
  for (const key of rule.recipient_role_keys)
    parts.push(roles.find((role) => role.key === key)?.name ?? key);
  return parts.join(', ');
}

function RuleDialog({
  workspace,
  editing,
  onClose,
}: {
  workspace: AlertRulesWorkspace;
  editing: AlertRule | null;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const [form, setForm] = useState<AlertRuleInput>(() =>
    editing
      ? {
          name: editing.name,
          event_type: editing.event_type,
          branch_id: editing.branch_id,
          severity: editing.severity,
          notify_owner: editing.notify_owner,
          notify_owner_manager: editing.notify_owner_manager,
          recipient_role_keys: editing.recipient_role_keys,
          enabled: editing.enabled,
        }
      : emptyRule(workspace.can_use_all_branches ? null : (workspace.branches[0]?.id ?? null)),
  );
  const hasRecipient =
    form.notify_owner || form.notify_owner_manager || form.recipient_role_keys.length > 0;
  const valid = form.name.trim().length >= 2 && form.name.trim().length <= 120 && hasRecipient;
  const save = useMutation({
    meta: { toast: false },
    mutationFn: () =>
      saveAlertRule({
        ruleId: editing?.id ?? null,
        version: editing?.version ?? null,
        rule: form,
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: alertRulesKey });
      toast.add({ title: editing ? 'Rule updated' : 'Rule created', type: 'success' });
      onClose();
    },
    onError: (error) => {
      if (isVersionConflictCode((error as { code?: unknown }).code))
        void queryClient.invalidateQueries({ queryKey: alertRulesKey });
      toast.add({ title: 'Rule not saved', description: errorMessage(error), type: 'error' });
    },
  });
  const toggleRole = (key: string, checked: boolean) =>
    setForm((current) => ({
      ...current,
      recipient_role_keys: checked
        ? [...current.recipient_role_keys, key]
        : current.recipient_role_keys.filter((value) => value !== key),
    }));

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent size="lg">
        <DialogHeader>
          <DialogTitle>{editing ? 'Edit notification rule' : 'New notification rule'}</DialogTitle>
          <DialogDescription>
            People are only told about records they can already see.
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-4">
          <div className="grid gap-1.5">
            <Label htmlFor="alert-rule-name">Rule name</Label>
            <Input
              id="alert-rule-name"
              value={form.name}
              maxLength={120}
              placeholder="Tell managers about cancelled bookings"
              onChange={(event) => setForm({ ...form, name: event.target.value })}
            />
          </div>
          <div className="grid gap-4 sm:grid-cols-3">
            <div className="grid gap-1.5">
              <Label>When</Label>
              <Select
                value={form.event_type}
                onValueChange={(value) =>
                  setForm({ ...form, event_type: value as AlertRuleInput['event_type'] })
                }
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {alertRuleEvents.map((event) => (
                    <SelectItem key={event.value} value={event.value}>
                      {event.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="grid gap-1.5">
              <Label>Branch</Label>
              <Select
                value={form.branch_id ?? allBranches}
                onValueChange={(value) =>
                  setForm({ ...form, branch_id: value === allBranches ? null : String(value) })
                }
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {workspace.can_use_all_branches ? (
                    <SelectItem value={allBranches}>All branches</SelectItem>
                  ) : null}
                  {workspace.branches.map((branch) => (
                    <SelectItem key={branch.id} value={branch.id}>
                      {branch.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="grid gap-1.5">
              <Label>Severity</Label>
              <Select
                value={form.severity}
                onValueChange={(value) =>
                  setForm({ ...form, severity: value as AlertRuleInput['severity'] })
                }
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {alertRuleSeverities.map((severity) => (
                    <SelectItem key={severity} value={severity}>
                      {severity === 'CRITICAL'
                        ? 'Critical (marked urgent)'
                        : severity === 'WARNING'
                          ? 'Warning'
                          : 'Info'}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
          <div className="grid gap-2">
            <Label>Notify</Label>
            <label className="flex items-center gap-2 text-sm">
              <Checkbox
                checked={form.notify_owner}
                onCheckedChange={(checked) => setForm({ ...form, notify_owner: checked === true })}
              />
              The record owner
            </label>
            <label className="flex items-center gap-2 text-sm">
              <Checkbox
                checked={form.notify_owner_manager}
                onCheckedChange={(checked) =>
                  setForm({ ...form, notify_owner_manager: checked === true })
                }
              />
              The owner&apos;s Team Manager
            </label>
            <div className="grid max-h-44 gap-2 overflow-y-auto rounded-md border p-3 sm:grid-cols-2">
              {workspace.roles.map((role) => (
                <label key={role.key} className="flex items-center gap-2 text-sm">
                  <Checkbox
                    checked={form.recipient_role_keys.includes(role.key)}
                    onCheckedChange={(checked) => toggleRole(role.key, checked === true)}
                  />
                  Everyone who is {role.name}
                </label>
              ))}
            </div>
            {!hasRecipient ? (
              <p className="text-xs text-destructive">Choose at least one recipient.</p>
            ) : null}
          </div>
          <label className="flex items-center gap-2 text-sm">
            <Switch
              checked={form.enabled}
              onCheckedChange={(checked) => setForm({ ...form, enabled: checked })}
            />
            Rule is on (it starts from now and does not replay older events)
          </label>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button disabled={!valid || save.isPending} onClick={() => save.mutate()}>
            {save.isPending ? 'Saving…' : editing ? 'Save changes' : 'Create rule'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function AlertRulesPanel() {
  const workspaceSession = useWorkspaceSession();
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState<AlertRule | 'new' | null>(null);
  const [removing, setRemoving] = useState<AlertRule | null>(null);
  const query = useQuery({
    queryKey: [...alertRulesKey, workspaceSession?.organizationId ?? 'no-organization'],
    queryFn: ({ signal }) => fetchAlertRules(signal),
    staleTime: 60_000,
  });
  const toggle = useMutation({
    meta: { toast: false },
    mutationFn: (rule: AlertRule) =>
      saveAlertRule({
        ruleId: rule.id,
        version: rule.version,
        rule: {
          name: rule.name,
          event_type: rule.event_type,
          branch_id: rule.branch_id,
          severity: rule.severity,
          notify_owner: rule.notify_owner,
          notify_owner_manager: rule.notify_owner_manager,
          recipient_role_keys: rule.recipient_role_keys,
          enabled: !rule.enabled,
        },
      }),
    onSettled: () => void queryClient.invalidateQueries({ queryKey: alertRulesKey }),
    onError: (error) =>
      toast.add({ title: 'Rule not changed', description: errorMessage(error), type: 'error' }),
  });
  const remove = useMutation({
    meta: { toast: false },
    mutationFn: (rule: AlertRule) => deleteAlertRule(rule.id, rule.version),
    onSuccess: () => {
      toast.add({ title: 'Rule removed', type: 'success' });
      setRemoving(null);
    },
    onSettled: () => void queryClient.invalidateQueries({ queryKey: alertRulesKey }),
    onError: (error) =>
      toast.add({ title: 'Rule not removed', description: errorMessage(error), type: 'error' }),
  });

  return (
    <Card className="overflow-hidden shadow-none">
      <CardHeader className="flex-row items-center gap-3 space-y-0 border-b">
        <span className="grid size-9 place-items-center rounded-lg bg-violet-50 text-violet-600">
          <Workflow className="size-4" />
        </span>
        <div className="min-w-0 flex-1">
          <CardTitle className="text-base">Notification rules</CardTitle>
          <CardDescription>
            Who is told when something happens. Checked every minute; each person is told once per
            event.
          </CardDescription>
        </div>
        {query.data ? (
          <Button size="sm" onClick={() => setEditing('new')}>
            <Plus className="size-3.5" /> New rule
          </Button>
        ) : null}
      </CardHeader>
      <CardContent className="overflow-x-auto p-0">
        {query.isPending ? (
          <div className="space-y-2 p-4">
            <Skeleton className="h-9 w-full" />
            <Skeleton className="h-9 w-full" />
          </div>
        ) : null}
        {query.isError ? (
          <div className="flex items-center justify-between gap-3 p-6 text-sm text-muted-foreground">
            Notification rules could not be loaded.
            <Button variant="outline" size="sm" onClick={() => void query.refetch()}>
              Retry
            </Button>
          </div>
        ) : null}
        {query.data ? (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Rule</TableHead>
                <TableHead>When</TableHead>
                <TableHead>Branch</TableHead>
                <TableHead>Notify</TableHead>
                <TableHead>Severity</TableHead>
                <TableHead>Sent (7 days)</TableHead>
                <TableHead>On</TableHead>
                <TableHead className="text-right">Action</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {query.data.rules.map((rule) => (
                <TableRow key={rule.id}>
                  <TableCell className="font-medium text-heading">{rule.name}</TableCell>
                  <TableCell className="whitespace-nowrap text-sm">
                    {alertRuleEventLabel(rule.event_type)}
                  </TableCell>
                  <TableCell className="whitespace-nowrap text-sm text-muted-foreground">
                    {rule.branch_name ?? 'All branches'}
                  </TableCell>
                  <TableCell className="min-w-56 text-xs text-muted-foreground">
                    {recipientSummary(rule, query.data.roles)}
                  </TableCell>
                  <TableCell>
                    <Badge variant={severityVariant[rule.severity]}>{rule.severity}</Badge>
                  </TableCell>
                  <TableCell className="text-sm">{rule.sent_last_7_days}</TableCell>
                  <TableCell>
                    <Switch
                      checked={rule.enabled}
                      disabled={toggle.isPending || !rule.can_edit}
                      aria-label={rule.enabled ? 'Turn rule off' : 'Turn rule on'}
                      onCheckedChange={() => toggle.mutate(rule)}
                    />
                  </TableCell>
                  <TableCell className="whitespace-nowrap text-right">
                    {rule.can_edit ? (
                      <>
                        <Button
                          variant="ghost"
                          size="sm"
                          aria-label="Edit rule"
                          onClick={() => setEditing(rule)}
                        >
                          <Pencil className="size-3.5" />
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          aria-label="Remove rule"
                          onClick={() => setRemoving(rule)}
                        >
                          <Trash2 className="size-3.5 text-destructive" />
                        </Button>
                      </>
                    ) : (
                      <span className="text-xs text-muted-foreground">View only</span>
                    )}
                  </TableCell>
                </TableRow>
              ))}
              {!query.data.rules.length ? (
                <TableRow>
                  <TableCell
                    colSpan={8}
                    className="py-10 text-center text-sm text-muted-foreground"
                  >
                    No notification rules yet. Create one to tell people when a lead is lost, a
                    booking is cancelled or a complaint is opened.
                  </TableCell>
                </TableRow>
              ) : null}
            </TableBody>
          </Table>
        ) : null}
      </CardContent>
      {query.data && editing ? (
        <RuleDialog
          workspace={query.data}
          editing={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
        />
      ) : null}
      {removing ? (
        <Dialog open onOpenChange={(open) => !open && setRemoving(null)}>
          <DialogContent size="sm">
            <DialogHeader>
              <DialogTitle>Remove this rule?</DialogTitle>
              <DialogDescription>
                &ldquo;{removing.name}&rdquo; stops sending notifications. Notifications already
                sent stay in people&apos;s history.
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button variant="outline" onClick={() => setRemoving(null)}>
                Keep rule
              </Button>
              <Button
                variant="destructive"
                disabled={remove.isPending}
                onClick={() => remove.mutate(removing)}
              >
                Remove rule
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}
    </Card>
  );
}
