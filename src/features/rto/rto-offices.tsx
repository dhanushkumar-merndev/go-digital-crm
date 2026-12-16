'use client';

import { useQuery } from '@tanstack/react-query';
import { Pencil, Plus, Search, X } from 'lucide-react';
import { usePathname, useRouter } from 'next/navigation';
import { useState } from 'react';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import {
  FormDialog,
  FormDialogCheckbox,
  FormDialogField,
  FormDialogSection,
} from '@/components/shared/form-dialog';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { EmptyState, ErrorState } from '@/components/shared/page-states';
import { SectionCard } from '@/components/shared/section-card';
import { UnderlineTabs } from '@/components/shared/underline-tabs';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Textarea } from '@/components/ui/textarea';
import type { PageSpec } from '@/lib/domain';
import { retryRpcRead } from '@/lib/supabase/read-rpc';
import { cn } from '@/lib/utils';
import {
  docGroupLabels,
  docGroups,
  feeCodeLabels,
  feeCodes,
  fetchRtoOffices,
  fetchRtoSettings,
  fuelLabels,
  fuels,
  rupees,
  saveRtoDocumentType,
  saveRtoFeeRate,
  saveRtoOffice,
  saveRtoSettings,
  type FeeCode,
  type FeeRateInput,
  type RtoDocGroup,
  type RtoDocumentType,
  type RtoFeeRate,
  type RtoOffice,
  type RtoSettings,
} from './rto-api';
import { inputValue, numberOrNull, useRtoAction } from './rto-case-shared';

// RTO Offices: where the desk registers cars, which papers each registration needs, and the tax
// and fee rates the estimate uses. The RTO Manager edits; the RTO Executive reads.

type Tab = 'offices' | 'checklist' | 'fees' | 'settings';

export function RtoOfficesPage({ spec }: { spec: PageSpec }) {
  const session = useWorkspaceSession();
  const scope = workspaceQueryScope(session);
  const [tab, setTab] = useState<Tab>('offices');
  const offices = useQuery({
    queryKey: ['rto-offices', ...scope, true],
    queryFn: ({ signal }) => fetchRtoOffices(true, signal),
    retry: retryRpcRead,
  });
  const settings = useQuery({
    queryKey: ['rto-settings', ...scope],
    queryFn: ({ signal }) => fetchRtoSettings(signal),
    retry: retryRpcRead,
  });
  const header = <PageHeader spec={{ ...spec, primaryAction: undefined }} />;
  if (offices.isPending || settings.isPending)
    return (
      <PageShell>
        {header}
        <Skeleton className="h-10 rounded-lg" />
        <Skeleton className="h-[420px] rounded-xl" />
      </PageShell>
    );
  if (offices.isError || settings.isError || !offices.data || !settings.data)
    return (
      <PageShell>
        {header}
        <ErrorState
          title="RTO offices could not be loaded"
          description="Try again. If it keeps failing, your RTO permission may have changed."
          reference="GDM-RTO-OFFICES"
          onRetry={() => {
            void offices.refetch();
            void settings.refetch();
          }}
          retrying={offices.isFetching || settings.isFetching}
        />
      </PageShell>
    );
  const lead = offices.data.is_lead;
  return (
    <PageShell>
      {header}
      <UnderlineTabs
        ariaLabel="RTO setup"
        value={tab}
        onValueChange={setTab}
        tabs={[
          { value: 'offices', label: 'Offices', count: offices.data.rows.length },
          { value: 'checklist', label: 'Document checklist' },
          { value: 'fees', label: 'Tax & fees' },
          { value: 'settings', label: 'Settings' },
        ]}
      />
      {tab === 'offices' ? (
        <OfficesTab rows={offices.data.rows} branches={offices.data.branches} lead={lead} />
      ) : null}
      {tab === 'checklist' ? (
        <ChecklistTab rows={settings.data.document_types} lead={lead} />
      ) : null}
      {tab === 'fees' ? <FeesTab rows={settings.data.fee_rates} lead={lead} /> : null}
      {tab === 'settings' ? <SettingsTab data={settings.data} lead={lead} /> : null}
    </PageShell>
  );
}

// ------------------------------------------------------------------ offices
function OfficesTab({
  rows,
  branches,
  lead,
}: {
  rows: RtoOffice[];
  branches: { id: string; name: string }[];
  lead: boolean;
}) {
  const pathname = usePathname();
  const router = useRouter();
  const role = pathname.split('/')[1] ?? 'rto';
  const [editing, setEditing] = useState<RtoOffice | 'new' | null>(null);
  return (
    <SectionCard
      title="RTO offices"
      description="Each branch’s cars are registered at the office that serves it"
      flush
      action={
        lead ? (
          <Button size="sm" className="h-8 gap-1" onClick={() => setEditing('new')}>
            <Plus className="size-3.5" />
            Add office
          </Button>
        ) : null
      }
    >
      {rows.length === 0 ? (
        <EmptyState
          bare
          title="No RTO offices yet"
          description={
            lead
              ? 'Add the office each branch registers at, e.g. KA-03 Bengaluru East.'
              : 'The RTO Manager adds them.'
          }
        />
      ) : (
        <div className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Office</TableHead>
                <TableHead>Branches served</TableHead>
                <TableHead>Contact</TableHead>
                <TableHead className="text-right">Open</TableHead>
                <TableHead className="text-right">On Vahan</TableHead>
                <TableHead className="text-right">Registered 30 d</TableHead>
                <TableHead className="text-right">Avg days</TableHead>
                <TableHead className="text-right">Queries 30 d</TableHead>
                <TableHead className="w-8" />
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((row) => (
                <TableRow
                  key={row.id}
                  className={cn('cursor-pointer hover:bg-slate-50/80', !row.active && 'opacity-60')}
                  onClick={() => router.push(`/${role}/rto-cases?view=ALL&office=${row.id}`)}
                >
                  <TableCell>
                    <span className="block font-medium text-heading">
                      {row.code} · {row.name}
                    </span>
                    <span className="block text-[11px] text-muted-foreground">
                      {row.address ?? row.state_code}
                      {row.active ? '' : ' · inactive'}
                    </span>
                  </TableCell>
                  <TableCell className="max-w-56 text-xs">{row.branch_names ?? '—'}</TableCell>
                  <TableCell className="text-xs">
                    {[row.contact_phone, row.contact_email].filter(Boolean).join(' · ') || '—'}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">{row.open_cases}</TableCell>
                  <TableCell className="text-right tabular-nums">{row.on_vahan}</TableCell>
                  <TableCell className="text-right tabular-nums">{row.registered_30d}</TableCell>
                  <TableCell className="text-right tabular-nums">
                    {row.avg_days_to_number ?? '—'}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">{row.queries_30d}</TableCell>
                  <TableCell onClick={(event) => event.stopPropagation()}>
                    {lead ? (
                      <Button
                        variant="ghost"
                        size="icon"
                        className="size-7"
                        aria-label={`Edit ${row.code}`}
                        onClick={() => setEditing(row)}
                      >
                        <Pencil className="size-3.5" />
                      </Button>
                    ) : null}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
      {editing ? (
        <OfficeDialog
          office={editing === 'new' ? null : editing}
          branches={branches}
          onClose={() => setEditing(null)}
        />
      ) : null}
    </SectionCard>
  );
}

function OfficeDialog({
  office,
  branches,
  onClose,
}: {
  office: RtoOffice | null;
  branches: { id: string; name: string }[];
  onClose: () => void;
}) {
  const [form, setForm] = useState({
    state_code: office?.state_code ?? '',
    code: office?.code ?? '',
    name: office?.name ?? '',
    address: office?.address ?? '',
    contact_phone: office?.contact_phone ?? '',
    contact_email: office?.contact_email ?? '',
    notes: office?.notes ?? '',
    branch_ids: office?.branch_ids ?? [],
    active: office?.active ?? true,
  });
  const save = useRtoAction(saveRtoOffice, 'Office saved', onClose);
  const set = (key: keyof typeof form, value: string | boolean | string[]) =>
    setForm((current) => ({ ...current, [key]: value }));
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={office ? `Edit ${office.code}` : 'Add an RTO office'}
      description="Open cases of the branches it serves, with no office yet, get this one."
      size="lg"
      submitLabel="Save office"
      pending={save.isPending}
      submitDisabled={!form.state_code.trim() || !form.code.trim() || !form.name.trim()}
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate({
          officeId: office?.id ?? null,
          version: office?.version ?? null,
          office: form,
        });
      }}
    >
      <FormDialogSection title="Office" columns={2}>
        <FormDialogField label="State code" required hint="e.g. KA, MH, TN">
          <Input
            value={form.state_code}
            maxLength={2}
            onChange={(event) => set('state_code', event.target.value.toUpperCase())}
          />
        </FormDialogField>
        <FormDialogField label="Office code" required hint="e.g. KA-03">
          <Input
            value={form.code}
            maxLength={10}
            onChange={(event) => set('code', event.target.value.toUpperCase())}
          />
        </FormDialogField>
        <FormDialogField label="Name" required className="sm:col-span-2">
          <Input
            value={form.name}
            maxLength={120}
            placeholder="e.g. Bengaluru East (Indiranagar)"
            onChange={(event) => set('name', event.target.value)}
          />
        </FormDialogField>
        <FormDialogField label="Address" optional className="sm:col-span-2">
          <Textarea
            value={form.address}
            maxLength={300}
            onChange={(event) => set('address', event.target.value)}
          />
        </FormDialogField>
        <FormDialogField label="Phone" optional>
          <Input
            value={form.contact_phone}
            maxLength={40}
            onChange={(event) => set('contact_phone', event.target.value)}
          />
        </FormDialogField>
        <FormDialogField label="Email" optional>
          <Input
            value={form.contact_email}
            maxLength={120}
            onChange={(event) => set('contact_email', event.target.value)}
          />
        </FormDialogField>
      </FormDialogSection>
      <FormDialogSection title="Branches it serves" columns={2}>
        {branches.length === 0 ? (
          <p className="text-xs text-muted-foreground sm:col-span-2">
            No branches available in your current scope.
          </p>
        ) : (
          branches.map((branch) => (
            <FormDialogCheckbox
              key={branch.id}
              label={branch.name}
              checked={form.branch_ids.includes(branch.id)}
              onCheckedChange={(checked) =>
                set(
                  'branch_ids',
                  checked
                    ? [...form.branch_ids, branch.id]
                    : form.branch_ids.filter((id) => id !== branch.id),
                )
              }
            />
          ))
        )}
        {office ? (
          <FormDialogCheckbox
            label="Active"
            description="An inactive office is not offered on new cases."
            checked={form.active}
            onCheckedChange={(checked) => set('active', checked)}
          />
        ) : null}
      </FormDialogSection>
    </FormDialog>
  );
}

// ------------------------------------------------------------------ checklist
function ChecklistTab({ rows, lead }: { rows: RtoDocumentType[]; lead: boolean }) {
  const [editing, setEditing] = useState<RtoDocumentType | 'new' | null>(null);
  const [filterText, setFilterText] = useState('');
  const term = filterText.trim().toLowerCase();
  const filtered = term ? rows.filter((row) => row.name.toLowerCase().includes(term)) : rows;
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-muted-foreground">
          New cases get the papers for their registration type and buyer. Insurance is ticked from
          the Insurance desk’s policy.
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative w-56">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              className="h-8 bg-white pr-7 pl-8 text-xs"
              placeholder="Filter checklist…"
              value={filterText}
              onChange={(event) => setFilterText(event.target.value)}
            />
            {filterText ? (
              <button
                type="button"
                aria-label="Clear checklist filter"
                onClick={() => setFilterText('')}
                className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
              >
                <X className="size-3.5" />
              </button>
            ) : null}
          </div>
          {lead ? (
            <Button size="sm" className="h-8 gap-1" onClick={() => setEditing('new')}>
              <Plus className="size-3.5" />
              Add document
            </Button>
          ) : null}
        </div>
      </div>
      {docGroups.map((group) => {
        const items = filtered.filter((row) => row.doc_group === group);
        if (items.length === 0) return null;
        return (
          <SectionCard key={group} title={docGroupLabels[group]} flush>
            <div className="overflow-x-auto">
              <Table>
                <TableBody>
                  {items.map((row) => (
                    <TableRow
                      key={row.id}
                      className={cn('hover:bg-slate-50/80', !row.active && 'opacity-60')}
                    >
                      <TableCell className="text-sm text-heading">{row.name}</TableCell>
                      <TableCell className="w-48 text-right">
                        {row.auto_source ? (
                          <Badge variant="info" className="mr-1 rounded px-2 py-0 text-[11px]">
                            Automatic
                          </Badge>
                        ) : null}
                        <Badge
                          variant={row.required ? 'warning' : 'secondary'}
                          className="rounded px-2 py-0 text-[11px]"
                        >
                          {row.active ? (row.required ? 'Needed' : 'Optional') : 'Off'}
                        </Badge>
                      </TableCell>
                      <TableCell className="w-10">
                        {lead ? (
                          <Button
                            variant="ghost"
                            size="icon"
                            className="size-7"
                            aria-label={`Edit ${row.name}`}
                            onClick={() => setEditing(row)}
                          >
                            <Pencil className="size-3.5" />
                          </Button>
                        ) : null}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          </SectionCard>
        );
      })}
      {filtered.length === 0 && rows.length > 0 ? (
        <EmptyState bare title="No checklist item matches your filter" />
      ) : null}
      {editing ? (
        <DocumentTypeDialog
          row={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
        />
      ) : null}
    </div>
  );
}

function DocumentTypeDialog({
  row,
  onClose,
}: {
  row: RtoDocumentType | null;
  onClose: () => void;
}) {
  const [group, setGroup] = useState<RtoDocGroup>(row?.doc_group ?? 'INDIVIDUAL');
  const [name, setName] = useState(row?.name ?? '');
  const [required, setRequired] = useState(row?.required ?? true);
  const [active, setActive] = useState(row?.active ?? true);
  const [order, setOrder] = useState(inputValue(row?.sort_order ?? 200));
  const save = useRtoAction(saveRtoDocumentType, 'Checklist saved', onClose);
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={row ? `Edit ${row.name}` : 'Add a document to the checklist'}
      description="Applies to cases opened from now on. Open cases keep their checklist."
      size="md"
      submitLabel="Save"
      pending={save.isPending}
      submitDisabled={name.trim().length < 2}
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate({
          typeId: row?.id ?? null,
          version: row?.version ?? null,
          docGroup: group,
          name: name.trim(),
          required,
          sortOrder: numberOrNull(order) ?? 200,
          active,
        });
      }}
    >
      <FormDialogSection title="Document" columns={2}>
        <FormDialogField label="Asked for" required>
          <Select value={group} onValueChange={(value) => setGroup(value as RtoDocGroup)}>
            <SelectTrigger className="w-full" aria-label="Asked for">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {docGroups.map((value) => (
                <SelectItem key={value} value={value}>
                  {docGroupLabels[value]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </FormDialogField>
        <FormDialogField label="Order" optional>
          <Input
            inputMode="numeric"
            value={order}
            onChange={(event) => setOrder(event.target.value)}
          />
        </FormDialogField>
        <FormDialogField label="Name" required className="sm:col-span-2">
          <Input value={name} maxLength={120} onChange={(event) => setName(event.target.value)} />
        </FormDialogField>
        <FormDialogCheckbox
          label="Needed before applying on Vahan"
          checked={required}
          onCheckedChange={setRequired}
        />
        <FormDialogCheckbox label="Active" checked={active} onCheckedChange={setActive} />
      </FormDialogSection>
    </FormDialog>
  );
}

// ------------------------------------------------------------------ tax and fees
function band(row: RtoFeeRate) {
  if (row.price_to === null && !row.price_from) return 'Any price';
  if (row.price_to === null) return `Above ${rupees(row.price_from)}`;
  return `${rupees(row.price_from ?? 0)} – ${rupees(row.price_to)}`;
}

function FeesTab({ rows, lead }: { rows: RtoFeeRate[]; lead: boolean }) {
  const [editing, setEditing] = useState<RtoFeeRate | 'new' | null>(null);
  const [searchText, setSearchText] = useState('');
  const term = searchText.trim().toLowerCase();
  const filtered = term
    ? rows.filter((row) =>
        `${row.name} ${feeCodeLabels[row.fee_code]} ${row.state_code ?? 'all'} ${row.fuel ?? 'any'}`
          .toLowerCase()
          .includes(term),
      )
    : rows;
  return (
    <SectionCard
      title="Tax and fee rates"
      description="Road tax is a percent of the invoice value by price band and fuel; other fees are fixed. A blank state applies everywhere."
      flush
      action={
        <div className="flex flex-wrap items-center gap-2">
          {rows.length > 0 ? (
            <div className="relative w-52">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                className="h-8 bg-white pr-7 pl-8 text-xs"
                placeholder="Filter by fee, state, fuel…"
                value={searchText}
                onChange={(event) => setSearchText(event.target.value)}
              />
              {searchText ? (
                <button
                  type="button"
                  aria-label="Clear fee filter"
                  onClick={() => setSearchText('')}
                  className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
                >
                  <X className="size-3.5" />
                </button>
              ) : null}
            </div>
          ) : null}
          {lead ? (
            <Button size="sm" className="h-8 gap-1" onClick={() => setEditing('new')}>
              <Plus className="size-3.5" />
              Add rate
            </Button>
          ) : null}
        </div>
      }
    >
      {rows.length === 0 ? (
        <EmptyState bare title="No rates yet" />
      ) : filtered.length === 0 ? (
        <EmptyState bare title="No rates match your filter" />
      ) : (
        <div className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Fee</TableHead>
                <TableHead>State</TableHead>
                <TableHead>Fuel</TableHead>
                <TableHead>Invoice value</TableHead>
                <TableHead className="text-right">Rate</TableHead>
                <TableHead className="w-8" />
              </TableRow>
            </TableHeader>
            <TableBody>
              {filtered.map((row) => (
                <TableRow
                  key={row.id}
                  className={cn('hover:bg-slate-50/80', !row.active && 'opacity-60')}
                >
                  <TableCell>
                    <span className="block text-sm text-heading">{row.name}</span>
                    <span className="block text-[11px] text-muted-foreground">
                      {feeCodeLabels[row.fee_code]}
                      {row.active ? '' : ' · off'}
                    </span>
                  </TableCell>
                  <TableCell className="text-xs">{row.state_code ?? 'All'}</TableCell>
                  <TableCell className="text-xs">
                    {row.fuel ? (fuelLabels[row.fuel] ?? row.fuel) : 'Any'}
                  </TableCell>
                  <TableCell className="text-xs">{band(row)}</TableCell>
                  <TableCell className="text-right tabular-nums">
                    {row.percent !== null ? `${row.percent}%` : rupees(row.amount)}
                  </TableCell>
                  <TableCell>
                    {lead ? (
                      <Button
                        variant="ghost"
                        size="icon"
                        className="size-7"
                        aria-label={`Edit ${row.name}`}
                        onClick={() => setEditing(row)}
                      >
                        <Pencil className="size-3.5" />
                      </Button>
                    ) : null}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
      {editing ? (
        <FeeRateDialog row={editing === 'new' ? null : editing} onClose={() => setEditing(null)} />
      ) : null}
    </SectionCard>
  );
}

function FeeRateDialog({ row, onClose }: { row: RtoFeeRate | null; onClose: () => void }) {
  const [form, setForm] = useState<FeeRateInput>({
    fee_code: row?.fee_code ?? 'ROAD_TAX',
    name: row?.name ?? feeCodeLabels.ROAD_TAX,
    state_code: row?.state_code ?? '',
    fuel: row?.fuel ?? '',
    price_from: inputValue(row?.price_from),
    price_to: inputValue(row?.price_to),
    percent: inputValue(row?.percent),
    amount: inputValue(row?.amount),
    sort_order: inputValue(row?.sort_order ?? 200),
    active: row?.active ?? true,
  });
  const save = useRtoAction(saveRtoFeeRate, 'Rate saved', onClose);
  const set = (key: keyof FeeRateInput, value: string | boolean) =>
    setForm((current) => ({ ...current, [key]: value }));
  const hasRate = Boolean(form.percent.trim() || form.amount.trim());
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={row ? `Edit ${row.name}` : 'Add a tax or fee rate'}
      description="Give a percent (of the invoice value) or a fixed amount."
      size="lg"
      submitLabel="Save rate"
      pending={save.isPending}
      submitDisabled={!form.name.trim() || !hasRate}
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate({ rateId: row?.id ?? null, version: row?.version ?? null, rate: form });
      }}
    >
      <FormDialogSection title="Fee" columns={2}>
        <FormDialogField label="Kind" required>
          <Select
            value={form.fee_code}
            disabled={Boolean(row)}
            onValueChange={(value) => {
              set('fee_code', value as FeeCode);
              if (!row) set('name', feeCodeLabels[value as FeeCode]);
            }}
          >
            <SelectTrigger className="w-full" aria-label="Kind">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {feeCodes.map((value) => (
                <SelectItem key={value} value={value}>
                  {feeCodeLabels[value]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </FormDialogField>
        <FormDialogField label="Name" required>
          <Input
            value={form.name}
            maxLength={120}
            onChange={(event) => set('name', event.target.value)}
          />
        </FormDialogField>
        <FormDialogField label="State code" optional hint="Blank = every state">
          <Input
            value={form.state_code}
            maxLength={2}
            onChange={(event) => set('state_code', event.target.value.toUpperCase())}
          />
        </FormDialogField>
        <FormDialogField label="Fuel" optional>
          <Select
            value={form.fuel || 'any'}
            onValueChange={(value) => set('fuel', value === 'any' ? '' : String(value))}
          >
            <SelectTrigger className="w-full" aria-label="Fuel">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="any">Any fuel</SelectItem>
              {fuels.map((value) => (
                <SelectItem key={value} value={value}>
                  {fuelLabels[value]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </FormDialogField>
        <FormDialogField label="Invoice value from (₹)" optional>
          <Input
            inputMode="decimal"
            value={form.price_from}
            onChange={(event) => set('price_from', event.target.value)}
          />
        </FormDialogField>
        <FormDialogField label="Invoice value up to (₹)" optional hint="Blank = no upper limit">
          <Input
            inputMode="decimal"
            value={form.price_to}
            onChange={(event) => set('price_to', event.target.value)}
          />
        </FormDialogField>
        <FormDialogField label="Percent of invoice" optional>
          <Input
            inputMode="decimal"
            value={form.percent}
            onChange={(event) => set('percent', event.target.value)}
          />
        </FormDialogField>
        <FormDialogField label="Fixed amount (₹)" optional>
          <Input
            inputMode="decimal"
            value={form.amount}
            onChange={(event) => set('amount', event.target.value)}
          />
        </FormDialogField>
        {row ? (
          <FormDialogCheckbox
            label="Active"
            checked={form.active}
            onCheckedChange={(checked) => set('active', checked)}
          />
        ) : null}
      </FormDialogSection>
    </FormDialog>
  );
}

// ------------------------------------------------------------------ settings
function SettingsTab({ data, lead }: { data: RtoSettings; lead: boolean }) {
  const current = data.settings;
  const [form, setForm] = useState({
    tr_validity_days: String(current.tr_validity_days),
    choice_validity_days: String(current.choice_validity_days),
    vahan_alert_days: String(current.vahan_alert_days),
    plate_alert_days: String(current.plate_alert_days),
  });
  const save = useRtoAction(saveRtoSettings, 'Settings saved');
  const fields: { key: keyof typeof form; label: string; hint: string }[] = [
    {
      key: 'tr_validity_days',
      label: 'Temporary registration valid for (days)',
      hint: 'Used when no date is given',
    },
    {
      key: 'choice_validity_days',
      label: 'Choice number allotment valid for (days)',
      hint: 'Default for a new choice number',
    },
    {
      key: 'vahan_alert_days',
      label: 'Flag a case on Vahan after (days)',
      hint: 'Shows on the dashboard as waiting too long',
    },
    {
      key: 'plate_alert_days',
      label: 'Flag a plate not fitted after (days)',
      hint: 'Counted from the number allotment',
    },
  ];
  const validSettings = Object.values(form).every((value) => {
    const parsed = numberOrNull(value);
    return parsed !== null && parsed > 0;
  });
  return (
    <SectionCard title="Desk settings" description="Defaults and alerts for every RTO case">
      <div className="grid max-w-3xl gap-4 sm:grid-cols-2">
        {fields.map((field) => (
          <label key={field.key} className="grid gap-1.5 text-xs font-medium text-label">
            {field.label}
            <Input
              inputMode="numeric"
              disabled={!lead}
              value={form[field.key]}
              onChange={(event) =>
                setForm((value) => ({ ...value, [field.key]: event.target.value }))
              }
            />
            <span className="text-[11px] font-normal text-muted-foreground">{field.hint}</span>
          </label>
        ))}
      </div>
      {lead ? (
        <Button
          className="mt-4"
          disabled={save.isPending || !validSettings}
          onClick={() =>
            save.mutate({
              version: current.version,
              settings: Object.fromEntries(
                Object.entries(form).map(([key, value]) => [key, numberOrNull(value) ?? 1]),
              ),
            })
          }
        >
          Save settings
        </Button>
      ) : null}
    </SectionCard>
  );
}
