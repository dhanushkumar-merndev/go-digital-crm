'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useState, type ReactNode } from 'react';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { FormDialog, FormDialogField, FormDialogSection } from '@/components/shared/form-dialog';
import { ErrorState } from '@/components/shared/page-states';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { DatePickerInput } from '@/components/ui/date-picker-input';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { toast } from '@/components/ui/toast';
import { retryRpcRead } from '@/lib/supabase/read-rpc';
import { cn } from '@/lib/utils';
import {
  accessoriesErrorText,
  fetchAccessoryFreeSettings,
  rupees,
  setAccessoryFree,
  type CatalogueRow,
  type FreeScope,
  type FreeSetting,
} from './accessories-api';
import { freeUntilText } from './accessory-picker';

// Free or paid per showroom (owner decision 2026-12-18). Head office's setting covers every
// showroom; a showroom's own setting wins over it; a free-until date ends the offer by itself.
// Only the Accessories Manager changes it; counter sales and packs keep their own prices.

function indiaToday() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
}

/**
 * A labelled group of buttons. FormDialogField is a <label>, which names and clicks only its first
 * control, so a button group or a checkbox list gets a group with its own heading instead.
 */
function ChoiceGroup({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <div
      role="group"
      aria-labelledby={`${id}-label`}
      className="grid content-start gap-1.5 text-xs font-medium text-heading"
    >
      <span id={`${id}-label`}>{label}</span>
      {children}
      {hint ? <span className="text-[11px] font-normal text-muted-foreground">{hint}</span> : null}
    </div>
  );
}

function settingText(setting: FreeSetting) {
  return setting.is_free ? freeUntilText(setting.free_until) : 'Paid';
}

/** The catalogue column: what customers pay for this item. */
export function AccessoryFreeSummary({ row }: { row: CatalogueRow }) {
  const free = row.free;
  if (!free) return <span className="text-muted-foreground">—</span>;
  if (free.head_office?.is_free)
    return (
      <span className="flex flex-col items-start gap-0.5">
        <Badge variant="success" className="rounded px-2 py-0 text-[11px]">
          {free.head_office.free_until
            ? freeUntilText(free.head_office.free_until)
            : 'Free everywhere'}
        </Badge>
        {free.paid_showrooms > 0 ? (
          <span className="text-[11px] text-muted-foreground">
            Paid at {free.paid_showrooms} showroom{free.paid_showrooms === 1 ? '' : 's'}
          </span>
        ) : null}
      </span>
    );
  if (free.free_showrooms > 0)
    return (
      <Badge variant="success" className="rounded px-2 py-0 text-[11px]">
        Free at {free.free_showrooms} showroom{free.free_showrooms === 1 ? '' : 's'}
      </Badge>
    );
  return <span className="text-muted-foreground">Paid</span>;
}

export function AccessoryFreeDialog({
  item,
  onClose,
}: {
  item: CatalogueRow;
  onClose: () => void;
}) {
  const session = useWorkspaceSession();
  const scope = workspaceQueryScope(session);
  const queryClient = useQueryClient();
  const settingsKey = ['accessories', 'free-settings', ...scope, item.id];
  const settings = useQuery({
    queryKey: settingsKey,
    queryFn: ({ signal }) => fetchAccessoryFreeSettings(item.id, signal),
    retry: retryRpcRead,
  });
  const [isFree, setIsFree] = useState(true);
  const [allShowrooms, setAllShowrooms] = useState(true);
  const [picked, setPicked] = useState<string[]>([]);
  const [freeUntil, setFreeUntil] = useState('');
  const [reason, setReason] = useState('');
  const today = indiaToday();

  const save = useMutation({
    meta: { toast: false },
    mutationFn: setAccessoryFree,
    onSuccess: (result, input) => {
      queryClient.setQueryData(settingsKey, result);
      void queryClient.invalidateQueries({ queryKey: ['accessories', 'catalogue'] });
      void queryClient.invalidateQueries({ queryKey: ['accessories', 'picker'] });
      toast.add({
        type: 'success',
        title:
          input.isFree === null
            ? 'Back on head office’s setting'
            : input.isFree
              ? `${item.name} is free`
              : `${item.name} is paid`,
      });
      if (input.isFree !== null) onClose();
    },
    onError: (error) =>
      toast.add({ type: 'error', title: 'Not saved', description: accessoriesErrorText(error) }),
  });

  const data = settings.data;
  const canEdit = data?.can_edit ?? false;
  const freeScope: FreeScope = allShowrooms ? 'ALL' : picked.length === 1 ? 'ONE' : 'SELECTED';
  const ready = canEdit && (allShowrooms || picked.length > 0);

  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={`Free or paid · ${item.name}`}
      description={`List price ${rupees(item.price)}. A free item costs the customer nothing on the quotation and the booking; the list price is kept and stock still moves. Counter sales and packs keep their own prices.`}
      size="lg"
      submitLabel={isFree ? 'Make free' : 'Make paid'}
      pending={save.isPending}
      submitDisabled={!ready}
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate({
          accessoryId: item.id,
          isFree,
          scope: freeScope,
          branchIds: picked,
          freeUntil: isFree && freeUntil ? freeUntil : null,
          reason,
        });
      }}
    >
      {settings.isPending ? (
        <Skeleton className="h-40 rounded-lg" />
      ) : settings.isError || !data ? (
        <ErrorState
          title="The showrooms could not be loaded"
          reference="GDM-ACCESSORY-FREE"
          onRetry={() => void settings.refetch()}
          retrying={settings.isFetching}
        />
      ) : (
        <>
          <FormDialogSection title="Today" columns={1}>
            <p className="text-xs text-muted-foreground">
              Head office:{' '}
              <span className="font-medium text-heading">
                {data.head_office ? settingText(data.head_office) : 'Paid (nothing set)'}
              </span>
              {data.head_office?.reason ? ` · ${data.head_office.reason}` : ''}
            </p>
            {data.showrooms.length === 0 ? (
              <p className="text-xs text-muted-foreground">No showrooms in your access.</p>
            ) : (
              <div className="divide-y rounded-md border">
                {data.showrooms.map((showroom) => (
                  <div key={showroom.branch_id} className="flex items-center gap-3 px-3 py-2">
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium text-heading">
                        {showroom.branch_name}
                      </p>
                      <p className="text-xs text-muted-foreground">
                        {showroom.own
                          ? `Own setting${showroom.own.reason ? ` · ${showroom.own.reason}` : ''}${
                              showroom.own.set_by_name ? ` · by ${showroom.own.set_by_name}` : ''
                            }`
                          : showroom.today.source === 'ALL'
                            ? 'Follows head office'
                            : 'Nothing set'}
                      </p>
                    </div>
                    <Badge
                      variant={showroom.today.free ? 'success' : 'secondary'}
                      className="rounded px-2 py-0 text-[11px]"
                    >
                      {showroom.today.free ? freeUntilText(showroom.today.free_until) : 'Paid'}
                    </Badge>
                    {showroom.own && canEdit ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={save.isPending}
                        onClick={() =>
                          save.mutate({
                            accessoryId: item.id,
                            isFree: null,
                            scope: 'ONE',
                            branchIds: [showroom.branch_id],
                            freeUntil: null,
                            reason: '',
                          })
                        }
                      >
                        Clear
                      </Button>
                    ) : null}
                  </div>
                ))}
              </div>
            )}
          </FormDialogSection>

          {canEdit ? (
            <FormDialogSection title="Change" columns={1}>
              <ChoiceGroup label="Customer pays">
                <div className="flex gap-2">
                  {[
                    { value: true, label: 'Free' },
                    { value: false, label: 'Paid' },
                  ].map((option) => (
                    <Button
                      key={option.label}
                      type="button"
                      size="sm"
                      variant={isFree === option.value ? 'default' : 'outline'}
                      aria-pressed={isFree === option.value}
                      onClick={() => setIsFree(option.value)}
                    >
                      {option.label}
                    </Button>
                  ))}
                </div>
              </ChoiceGroup>
              <ChoiceGroup
                label="Showrooms"
                hint={
                  data.can_set_all
                    ? 'All showrooms is head office’s setting; it also covers showrooms opened later. A showroom’s own setting wins over it.'
                    : 'All showrooms means each showroom you manage.'
                }
              >
                <div className="flex gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant={allShowrooms ? 'default' : 'outline'}
                    aria-pressed={allShowrooms}
                    onClick={() => setAllShowrooms(true)}
                  >
                    All showrooms
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant={!allShowrooms ? 'default' : 'outline'}
                    aria-pressed={!allShowrooms}
                    onClick={() => setAllShowrooms(false)}
                  >
                    Choose showrooms
                  </Button>
                </div>
                {!allShowrooms ? (
                  <div className="mt-2 grid gap-1.5 rounded-md border p-2 sm:grid-cols-2">
                    {data.showrooms.map((showroom) => (
                      <label
                        key={showroom.branch_id}
                        className={cn(
                          'flex cursor-pointer items-center gap-2 rounded px-2 py-1 text-sm',
                          picked.includes(showroom.branch_id) && 'bg-slate-50',
                        )}
                      >
                        <Checkbox
                          checked={picked.includes(showroom.branch_id)}
                          onCheckedChange={(checked) =>
                            setPicked((current) =>
                              checked
                                ? [...current, showroom.branch_id]
                                : current.filter((id) => id !== showroom.branch_id),
                            )
                          }
                        />
                        {showroom.branch_name}
                      </label>
                    ))}
                  </div>
                ) : null}
              </ChoiceGroup>
              {isFree ? (
                <FormDialogField
                  label="Free until"
                  optional
                  hint="Leave empty to keep it free until you change it. The last day counts."
                >
                  <DatePickerInput
                    value={freeUntil}
                    onChange={setFreeUntil}
                    min={today}
                    placeholder="No end date"
                  />
                </FormDialogField>
              ) : null}
              <FormDialogField label="Reason" optional>
                <Input
                  value={reason}
                  maxLength={200}
                  placeholder="For example: Diwali offer"
                  onChange={(event) => setReason(event.target.value)}
                />
              </FormDialogField>
            </FormDialogSection>
          ) : (
            <p className="text-xs text-muted-foreground">
              Only the Accessories Manager can change this.
            </p>
          )}
        </>
      )}
    </FormDialog>
  );
}
