'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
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
import { ScrollArea } from '@/components/ui/scroll-area';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Textarea } from '@/components/ui/textarea';
import { toast } from '@/components/ui/toast';
import { fetchUserAdministrationOptions } from './users/user-workspace-api';
import {
  customFieldErrorMessage,
  updateCustomField,
  type CustomFieldRecord,
} from './custom-field-workspace-api';

/**
 * Edit one custom field (§54.6 §34): label, help text, options, required, and which roles
 * see and edit it. No role ticked means every role that can open the record sees or edits
 * the field. Administrators always see and edit every field. A role that edits a field must
 * also see it; the server refuses anything else.
 */
export function CustomFieldEditDialog({
  record,
  onClose,
}: {
  record: CustomFieldRecord;
  onClose: () => void;
}) {
  const session = useWorkspaceSession();
  const queryClient = useQueryClient();
  const selectable = record.field_type === 'SELECT' || record.field_type === 'MULTI_SELECT';
  const [label, setLabel] = useState(record.label);
  const [helpText, setHelpText] = useState(record.help_text ?? '');
  const [optionsText, setOptionsText] = useState(
    record.options.map((option) => String(option)).join('\n'),
  );
  const [required, setRequired] = useState(record.required);
  const [visible, setVisible] = useState<string[]>(record.visible_role_keys);
  const [editable, setEditable] = useState<string[]>(record.editable_role_keys);
  const roles = useQuery({
    queryKey: ['tenant-user-administration-options', ...workspaceQueryScope(session), 'USER_ADMIN'],
    queryFn: () => fetchUserAdministrationOptions('USER_ADMIN'),
    staleTime: 60_000,
  });
  const options = optionsText
    .split('\n')
    .map((value) => value.trim())
    .filter(Boolean);
  const mutation = useMutation({
    meta: { toast: false },
    mutationFn: () =>
      updateCustomField({
        id: record.id,
        version: record.version,
        label,
        helpText,
        options: selectable ? options : [],
        required,
        visibleRoleKeys: visible,
        editableRoleKeys: editable,
      }),
    onSuccess: () => {
      toast.add({ type: 'success', title: 'Field saved', description: label.trim() });
      void queryClient.invalidateQueries({ queryKey: ['custom-field-administration'] });
      onClose();
    },
  });
  // Editing implies seeing: when visibility is limited, an editable role is always visible.
  const editableOutsideVisible =
    visible.length > 0 && editable.some((key) => !visible.includes(key));
  const valid =
    label.trim().length >= 2 &&
    label.trim().length <= 120 &&
    helpText.trim().length <= 300 &&
    (!selectable || options.length > 0) &&
    !editableOutsideVisible;

  function toggle(list: string[], key: string) {
    return list.includes(key) ? list.filter((value) => value !== key) : [...list, key];
  }
  const adminKeys = new Set(['client_admin', 'business_owner', 'system_administrator']);
  const roleRows = (roles.data?.roles ?? []).filter((role) => !adminKeys.has(role.role_key));

  return (
    <Dialog open onOpenChange={(open) => !open && !mutation.isPending && onClose()}>
      <DialogContent size="lg">
        <DialogHeader>
          <DialogTitle>Edit {record.label}</DialogTitle>
          <DialogDescription>
            {record.module} · <span className="font-mono">{record.field_key}</span> ·{' '}
            {record.field_type.replace('_', ' ')}. The key and type cannot change once values exist.
          </DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (valid) mutation.mutate();
          }}
        >
          <Label className="grid gap-1.5">
            Label
            <Input
              value={label}
              maxLength={120}
              onChange={(event) => setLabel(event.target.value)}
            />
          </Label>
          <Label className="grid gap-1.5">
            Help text
            <Textarea
              value={helpText}
              maxLength={300}
              rows={2}
              placeholder="Shown under the field, for example: As written on the customer's PAN card"
              onChange={(event) => setHelpText(event.target.value)}
            />
          </Label>
          {selectable ? (
            <Label className="grid gap-1.5">
              Options, one per line
              <Textarea
                value={optionsText}
                rows={4}
                onChange={(event) => setOptionsText(event.target.value)}
              />
            </Label>
          ) : null}
          <Label className="flex items-center gap-2 font-normal">
            <Checkbox checked={required} onCheckedChange={(value) => setRequired(value === true)} />
            Required when the record is saved
          </Label>
          <div className="grid gap-2">
            <div>
              <p className="text-sm font-medium">Who sees and edits it</p>
              <p className="text-xs text-muted-foreground">
                Leave a column empty for every role. Administrators always see and edit every field.
              </p>
            </div>
            {roles.isPending ? (
              <p className="text-sm text-muted-foreground">Loading roles…</p>
            ) : (
              <ScrollArea className="h-56 rounded-md border">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Role</TableHead>
                      <TableHead className="w-24 text-center">Sees</TableHead>
                      <TableHead className="w-24 text-center">Edits</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {roleRows.map((role) => (
                      <TableRow key={role.id}>
                        <TableCell className="text-sm">{role.name}</TableCell>
                        <TableCell className="text-center">
                          <Checkbox
                            aria-label={`${role.name} sees ${record.label}`}
                            checked={visible.includes(role.role_key)}
                            onCheckedChange={() => {
                              const next = toggle(visible, role.role_key);
                              setVisible(next);
                              if (!next.includes(role.role_key))
                                setEditable((list) => list.filter((key) => key !== role.role_key));
                            }}
                          />
                        </TableCell>
                        <TableCell className="text-center">
                          <Checkbox
                            aria-label={`${role.name} edits ${record.label}`}
                            checked={editable.includes(role.role_key)}
                            onCheckedChange={() => {
                              const next = toggle(editable, role.role_key);
                              setEditable(next);
                              if (
                                next.includes(role.role_key) &&
                                visible.length > 0 &&
                                !visible.includes(role.role_key)
                              )
                                setVisible((list) => [...list, role.role_key]);
                            }}
                          />
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </ScrollArea>
            )}
            <p className="text-xs text-muted-foreground">
              Sees:{' '}
              {visible.length
                ? `${visible.length} role${visible.length === 1 ? '' : 's'}`
                : 'every role'}{' '}
              · Edits:{' '}
              {editable.length
                ? `${editable.length} role${editable.length === 1 ? '' : 's'}`
                : 'every role that sees it'}
            </p>
          </div>
          {mutation.isError ? (
            <Alert variant="destructive">
              <AlertDescription>{customFieldErrorMessage(mutation.error)}</AlertDescription>
            </Alert>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={mutation.isPending} onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={!valid || mutation.isPending}>
              {mutation.isPending ? 'Saving…' : 'Save field'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
