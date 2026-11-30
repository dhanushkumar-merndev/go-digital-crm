'use client';

import { useInfiniteQuery } from '@tanstack/react-query';
import { History, Minus, Plus, RotateCcw } from 'lucide-react';
import { z } from 'zod';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { createClient } from '@/lib/supabase/client';

// Who edited a lead's or a customer's details, when, and from what to what. Written by
// triggers on every save (migration 202611250002_record_edit_history.sql) and read through
// get_record_edit_history, which returns rows only to someone who can already see the record.

const editSchema = z.object({
  id: z.uuid(),
  changed_at: z.string(),
  changed_by: z.uuid().nullable(),
  changed_by_name: z.string(),
  source_table: z.string(),
  change_kind: z.enum(['CHANGED', 'ADDED', 'REMOVED']),
  field_key: z.string(),
  field_label: z.string().nullable(),
  old_value: z.unknown().nullable(),
  new_value: z.unknown().nullable(),
});

const pageSchema = z.object({
  items: z.array(editSchema),
  next_cursor: z.object({ before_at: z.string(), before_id: z.uuid() }).nullable(),
});

type RecordEdit = z.infer<typeof editSchema>;
type Cursor = z.infer<typeof pageSchema>['next_cursor'];
export type EditHistoryResource = 'LEAD' | 'CUSTOMER';

export const recordEditHistoryQueryRoot = 'record-edit-history';

async function fetchEditHistory(
  resourceType: EditHistoryResource,
  resourceId: string,
  cursor: Cursor,
  signal?: AbortSignal,
) {
  const request = createClient().rpc('get_record_edit_history', {
    target_resource_type: resourceType,
    target_resource_id: resourceId,
    target_limit: 50,
    target_before_at: cursor?.before_at ?? null,
    target_before_id: cursor?.before_id ?? null,
  });
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return pageSchema.parse(data);
}

const fieldLabels: Record<string, string> = {
  customer_name: 'Customer name',
  full_name: 'Name',
  phone: 'Phone',
  primary_phone: 'Primary phone',
  email: 'Email',
  primary_email: 'Email',
  whatsapp_phone: 'WhatsApp number',
  interested_model: 'Interested model',
  lifecycle_status: 'Stage',
  temperature: 'Temperature',
  next_followup_at: 'Next follow-up',
  lost_reason: 'Lost reason',
  buyer_type: 'Buyer type',
  source: 'Source',
  source_detail: 'Source detail',
  campaign: 'Campaign',
  call_language: 'Call language',
  variant: 'Variant',
  fuel_type: 'Fuel',
  transmission: 'Transmission',
  colour_preference: 'Colour',
  usage: 'Usage',
  delivery_timeline: 'Delivery timeline',
  purchase_timeline: 'Purchase timeline',
  budget_min: 'Budget from',
  budget_max: 'Budget up to',
  preferred_brand: 'Preferred brand',
  purchase_type: 'Purchase type',
  finance_required: 'Finance required',
  finance_note: 'Finance note',
  exchange_required: 'Exchange required',
  expected_exchange_value: 'Expected exchange value',
  insurance_preference: 'Insurance preference',
  rto_preference: 'RTO preference',
  preferred_services: 'Preferred services',
  test_drive_required: 'Test drive required',
  competitors: 'Competitors',
  company_name: 'Company name',
  company_type: 'Company type',
  industry: 'Industry',
  gstin: 'GSTIN',
  pan: 'PAN',
  contact_person: 'Contact person',
  contact_designation: 'Contact designation',
  company_phone: 'Company phone',
  company_email: 'Company email',
  address_line: 'Company address',
  city: 'City',
  state: 'State',
  postal_code: 'PIN code',
  funding_mode: 'Funding',
  lease_type: 'Lease type',
  lessor_name: 'Leasing company',
  lease_tenure_months: 'Lease tenure (months)',
  type: 'Type',
  value: 'Value',
  is_primary: 'Primary',
  address_type: 'Address type',
  address: 'Address',
  registration: 'Registration',
  brand: 'Brand',
  model: 'Model',
  model_year: 'Model year',
  odometer_km: 'KMs driven',
  ownership: 'Ownership',
  purchase_year: 'Purchase year',
};

const collectionNames: Record<string, string> = {
  customer_contacts: 'Contact',
  customer_addresses: 'Address',
  customer_vehicles: 'Owned vehicle',
  lead_requirements: 'Requirement',
  lead_company_profiles: 'Company',
};

function humanize(key: string) {
  const text = key.replace(/_/g, ' ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function fieldName(edit: RecordEdit) {
  if (edit.field_label) return edit.field_label;
  if (edit.field_key.startsWith('custom:')) return 'Custom field';
  if (edit.field_key.startsWith('additional_fields.'))
    return humanize(edit.field_key.slice('additional_fields.'.length));
  const label = fieldLabels[edit.field_key] ?? humanize(edit.field_key);
  const group = collectionNames[edit.source_table];
  return group && edit.source_table.startsWith('customer_') ? `${group} · ${label}` : label;
}

const isoTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;

// Years and codes read wrong with digit grouping ("2,019").
const plainNumberKeys = /year|pin|postal|tenure/i;

function formatValue(value: unknown, key = ''): string {
  if (value === null || value === undefined || value === '') return 'Empty';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (typeof value === 'number')
    return plainNumberKeys.test(key) ? String(value) : value.toLocaleString('en-IN');
  if (typeof value === 'string') {
    if (isoTimestamp.test(value)) {
      const date = new Date(value);
      if (!Number.isNaN(date.getTime()))
        return new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeStyle: 'short' }).format(
          date,
        );
    }
    return value;
  }
  if (Array.isArray(value))
    return value.length ? value.map((item) => formatValue(item, key)).join(', ') : 'Empty';
  if (typeof value === 'object') {
    const parts = Object.entries(value as Record<string, unknown>)
      .filter(([, part]) => part !== null && part !== '' && part !== undefined)
      .map(([key, part]) => `${fieldLabels[key] ?? humanize(key)}: ${formatValue(part, key)}`);
    return parts.length ? parts.join(' · ') : 'Empty';
  }
  return String(value);
}

function formatWhen(value: string) {
  return new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeStyle: 'short' }).format(
    new Date(value),
  );
}

/** Edits of one save share a timestamp and an editor; show them as one entry. */
function groupBySave(edits: RecordEdit[]) {
  const groups: { key: string; at: string; by: string; edits: RecordEdit[] }[] = [];
  for (const edit of edits) {
    const key = `${edit.changed_at}|${edit.changed_by ?? ''}`;
    const last = groups[groups.length - 1];
    if (last && last.key === key) last.edits.push(edit);
    else groups.push({ key, at: edit.changed_at, by: edit.changed_by_name, edits: [edit] });
  }
  return groups;
}

function EditLine({ edit }: { edit: RecordEdit }) {
  if (edit.change_kind !== 'CHANGED') {
    const added = edit.change_kind === 'ADDED';
    const Icon = added ? Plus : Minus;
    return (
      <li className="flex gap-2 text-xs leading-5">
        <Icon
          className={`mt-1 size-3 shrink-0 ${added ? 'text-emerald-600' : 'text-destructive'}`}
        />
        <span>
          <span className="font-medium">
            {added ? 'Added' : 'Removed'}{' '}
            {(collectionNames[edit.source_table] ?? 'item').toLowerCase()}
          </span>
          <span className="text-muted-foreground">
            {' '}
            {formatValue(added ? edit.new_value : edit.old_value)}
          </span>
        </span>
      </li>
    );
  }
  return (
    <li className="text-xs leading-5">
      <span className="font-medium">{fieldName(edit)}</span>
      <span className="text-muted-foreground">: </span>
      <span className="text-muted-foreground line-through decoration-muted-foreground/50">
        {formatValue(edit.old_value, edit.field_key)}
      </span>
      <span className="text-muted-foreground"> → </span>
      <span>{formatValue(edit.new_value, edit.field_key)}</span>
    </li>
  );
}

/**
 * The edit history of one lead or customer, newest save first. Each entry shows who saved,
 * when, and every field that changed with its old and new value.
 */
export function RecordEditHistory({
  resourceType,
  resourceId,
}: {
  resourceType: EditHistoryResource;
  resourceId: string;
}) {
  const session = useWorkspaceSession();
  const history = useInfiniteQuery({
    queryKey: [
      recordEditHistoryQueryRoot,
      ...workspaceQueryScope(session),
      resourceType,
      resourceId,
    ],
    queryFn: ({ pageParam, signal }) =>
      fetchEditHistory(resourceType, resourceId, pageParam, signal),
    initialPageParam: null as Cursor,
    getNextPageParam: (page) => page.next_cursor,
    staleTime: 60_000,
    // Edits arrive through many screens (edit dialog, stage, temperature, requirements);
    // opening the tab always shows the latest.
    refetchOnMount: 'always',
  });

  if (history.isPending)
    return (
      <div className="space-y-3 p-5">
        <Skeleton className="h-12 w-full" />
        <Skeleton className="h-12 w-full" />
        <Skeleton className="h-12 w-full" />
      </div>
    );
  if (history.isError)
    return (
      <div className="flex flex-col items-center gap-3 p-8 text-center">
        <p className="text-sm text-muted-foreground">The edit history could not be loaded.</p>
        <Button size="sm" variant="outline" onClick={() => void history.refetch()}>
          <RotateCcw className="size-4" /> Try again
        </Button>
      </div>
    );

  const groups = groupBySave(history.data.pages.flatMap((page) => page.items));
  if (!groups.length)
    return (
      <p className="py-10 text-center text-sm text-muted-foreground">
        No one has edited these details yet.
      </p>
    );

  return (
    <div className="p-5">
      <ol>
        {groups.map((group, index) => (
          <li key={group.key} className="relative flex gap-3 pb-5 last:pb-0">
            {index < groups.length - 1 && (
              <span className="absolute left-4 top-8 h-[calc(100%-20px)] w-px bg-border" />
            )}
            <span className="z-10 grid size-8 shrink-0 place-items-center rounded-full border bg-background text-slate-600">
              <History className="size-4" />
            </span>
            <div className="min-w-0 flex-1 pt-0.5">
              <p className="flex flex-wrap items-center gap-2 text-sm font-semibold">
                {group.by}
                <Badge variant="secondary" className="font-normal">
                  {group.edits.length} {group.edits.length === 1 ? 'change' : 'changes'}
                </Badge>
              </p>
              <p className="text-[11px] text-muted-foreground">{formatWhen(group.at)}</p>
              <ul className="mt-1.5 space-y-0.5 break-words rounded-md border bg-muted/30 px-2.5 py-1.5">
                {group.edits.map((edit) => (
                  <EditLine key={edit.id} edit={edit} />
                ))}
              </ul>
            </div>
          </li>
        ))}
      </ol>
      {history.hasNextPage && (
        <div className="mt-4 flex justify-center">
          <Button
            size="sm"
            variant="outline"
            disabled={history.isFetchingNextPage}
            onClick={() => void history.fetchNextPage()}
          >
            {history.isFetchingNextPage ? 'Loading…' : 'Load older edits'}
          </Button>
        </div>
      )}
    </div>
  );
}
