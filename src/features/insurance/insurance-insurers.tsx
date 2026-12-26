'use client';

import { useQuery } from '@tanstack/react-query';
import { Pencil, Plus, Search, ShieldCheck, X } from 'lucide-react';
import { usePathname, useSearchParams } from 'next/navigation';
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
import { UnderlineTabs } from '@/components/shared/underline-tabs';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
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
import { replaceQueryString } from '@/lib/navigation/replace-query-string';
import { retryRpcRead } from '@/lib/supabase/read-rpc';
import { cn } from '@/lib/utils';
import {
  docGroupLabels,
  docGroups,
  fetchInsuranceInsurers,
  fetchInsuranceSettings,
  insurerTypeLabels,
  insurerTypes,
  rupees,
  saveInsuranceCoverOption,
  saveInsuranceDocumentType,
  saveInsuranceInsurer,
  saveInsuranceSettings,
  type InsuranceDocGroup,
  type InsuranceInsurer,
  type InsuranceInsurers,
  type InsuranceSettings,
  type InsurerType,
} from './insurance-api';
import { inputValue, numberOrNull, useInsuranceAction } from './insurance-case-shared';

// Insurers (owner plan 2026-12-15): the insurers the desk sells, the KYC checklist new cases get,
// and the covers (IRDAI sections and add-ons) with the policy terms. Everyone reads it; only the
// Insurance Manager edits, and only the Manager sees payout.

type View = 'insurers' | 'checklist' | 'covers';
const views: readonly View[] = ['insurers', 'checklist', 'covers'];

export function InsuranceInsurersPage({ spec }: { spec: PageSpec }) {
  const session = useWorkspaceSession();
  const scope = workspaceQueryScope(session);
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const [view, setView] = useState<View>(() => {
    const requested = searchParams.get('view') ?? '';
    return (views as readonly string[]).includes(requested) ? (requested as View) : 'insurers';
  });
  const [showInactive, setShowInactive] = useState(false);
  const [insurerSearch, setInsurerSearch] = useState('');
  const insurers = useQuery({
    queryKey: ['insurance-insurers', ...scope, showInactive],
    queryFn: ({ signal }) => fetchInsuranceInsurers(showInactive, signal),
    retry: retryRpcRead,
  });
  const settings = useQuery({
    queryKey: ['insurance-settings', ...scope],
    queryFn: ({ signal }) => fetchInsuranceSettings(signal),
    enabled: view !== 'insurers',
    retry: retryRpcRead,
  });
  const [editing, setEditing] = useState<InsuranceInsurer | 'new' | null>(null);

  const header = <PageHeader spec={{ ...spec, primaryAction: undefined }} />;
  if (insurers.isPending)
    return (
      <PageShell>
        {header}
        <Skeleton className="h-10 rounded-lg" />
        <Skeleton className="h-96 rounded-xl" />
      </PageShell>
    );
  if (insurers.isError || !insurers.data)
    return (
      <PageShell>
        {header}
        <ErrorState
          title="Insurers could not be loaded"
          reference="GDM-INSURANCE-INSURERS"
          onRetry={() => void insurers.refetch()}
          retrying={insurers.isFetching}
        />
      </PageShell>
    );
  const data = insurers.data;
  const lead = data.is_lead;
  const addonName = (code: string) =>
    data.addons.find((addon) => addon.code === code)?.name ?? code.replaceAll('_', ' ');
  const query = insurerSearch.trim().toLowerCase();
  const visibleInsurers = query
    ? data.rows.filter(
        (insurer) =>
          insurer.name.toLowerCase().includes(query) ||
          (insurer.branch_names ?? '').toLowerCase().includes(query) ||
          (insurer.contact_name ?? '').toLowerCase().includes(query),
      )
    : data.rows;

  return (
    <PageShell>
      {header}
      <UnderlineTabs
        ariaLabel="Insurer pages"
        value={view}
        onValueChange={(next) => {
          setView(next);
          replaceQueryString(pathname, next === 'insurers' ? '' : `view=${next}`);
        }}
        tabs={[
          { value: 'insurers', label: 'Insurers', count: data.rows.length },
          { value: 'checklist', label: 'KYC checklist' },
          { value: 'covers', label: 'Covers & terms' },
        ]}
        rightSlot={
          view === 'insurers' ? (
            <>
              <div className="relative w-52">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input
                  value={insurerSearch}
                  onChange={(event) => setInsurerSearch(event.target.value)}
                  placeholder="Filter insurers…"
                  aria-label="Filter insurers"
                  className="h-8 bg-white pr-7 pl-8 text-xs"
                />
                {insurerSearch ? (
                  <button
                    type="button"
                    aria-label="Clear insurer filter"
                    onClick={() => setInsurerSearch('')}
                    className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
                  >
                    <X className="size-3.5" />
                  </button>
                ) : null}
              </div>
              <label className="flex items-center gap-2 text-xs text-muted-foreground">
                <Checkbox
                  checked={showInactive}
                  onCheckedChange={(value) => setShowInactive(value === true)}
                />
                Show inactive
              </label>
              {lead ? (
                <Button size="sm" onClick={() => setEditing('new')}>
                  <Plus className="size-3.5" />
                  Add insurer
                </Button>
              ) : null}
            </>
          ) : null
        }
      />
      {view === 'insurers' ? (
        <Card className="sales-consultant-list-card overflow-hidden border-slate-200/90 shadow-none">
          <CardContent className="p-0">
            {visibleInsurers.length === 0 ? (
              <EmptyState
                bare
                className="m-4"
                icon={ShieldCheck}
                title={query ? 'No matching insurers' : 'No insurers yet'}
                description={
                  query
                    ? 'Try clearing the filter or showing inactive insurers.'
                    : lead
                      ? 'Add the insurance companies your desk sells.'
                      : 'Ask your Insurance Manager to add them.'
                }
              />
            ) : (
              <div className="overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Insurer</TableHead>
                      <TableHead>Branches</TableHead>
                      <TableHead>Add-ons offered</TableHead>
                      <TableHead>Contact</TableHead>
                      {lead ? <TableHead className="text-right">Payout</TableHead> : null}
                      <TableHead className="text-right">Quotes</TableHead>
                      <TableHead className="text-right">Policies</TableHead>
                      <TableHead className="text-right">Premium</TableHead>
                      <TableHead className="text-right">Win rate</TableHead>
                      <TableHead className="text-right">Days to issue</TableHead>
                      <TableHead>Status</TableHead>
                      <TableHead className="w-24" />
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {visibleInsurers.map((insurer) => {
                      const addons = insurer.addons_offered.length
                        ? insurer.addons_offered.map(addonName).join(', ')
                        : 'All add-ons';
                      return (
                        <TableRow
                          key={insurer.id}
                          className={cn('hover:bg-slate-50/80', !insurer.active && 'opacity-60')}
                        >
                          <TableCell>
                            <span className="block font-medium text-heading">{insurer.name}</span>
                            <span className="block text-[11px] text-muted-foreground">
                              {insurerTypeLabels[insurer.insurer_type]}
                            </span>
                          </TableCell>
                          <TableCell className="max-w-44 truncate text-xs">
                            {insurer.branch_names ?? 'All branches'}
                          </TableCell>
                          <TableCell className="max-w-56 truncate text-xs" title={addons}>
                            {addons}
                          </TableCell>
                          <TableCell className="text-xs">
                            {insurer.contact_name ?? '—'}
                            {insurer.contact_phone ? (
                              <span className="block text-muted-foreground">
                                {insurer.contact_phone}
                              </span>
                            ) : null}
                          </TableCell>
                          {lead ? (
                            <TableCell className="text-right tabular-nums">
                              {insurer.payout_percent === null ? '—' : `${insurer.payout_percent}%`}
                            </TableCell>
                          ) : null}
                          <TableCell className="text-right tabular-nums">
                            {insurer.quotes}
                            <span className="block text-[11px] text-muted-foreground">
                              {insurer.chosen} chosen
                            </span>
                          </TableCell>
                          <TableCell className="text-right tabular-nums">
                            {insurer.policies}
                          </TableCell>
                          <TableCell className="text-right tabular-nums">
                            {rupees(insurer.premium)}
                          </TableCell>
                          <TableCell className="text-right tabular-nums">
                            {insurer.win_rate === null ? '—' : `${insurer.win_rate}%`}
                          </TableCell>
                          <TableCell className="text-right tabular-nums">
                            {insurer.avg_days_to_issue ?? '—'}
                          </TableCell>
                          <TableCell>
                            <Badge
                              variant={insurer.active ? 'success' : 'secondary'}
                              className="rounded px-2 py-0 text-[11px]"
                            >
                              {insurer.active ? 'Active' : 'Inactive'}
                            </Badge>
                          </TableCell>
                          <TableCell>
                            {lead ? (
                              <Button
                                variant="ghost"
                                size="sm"
                                className="h-7"
                                onClick={() => setEditing(insurer)}
                              >
                                <Pencil className="size-3.5" />
                                Edit
                              </Button>
                            ) : null}
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </div>
            )}
          </CardContent>
        </Card>
      ) : settings.isPending ? (
        <Skeleton className="h-96 rounded-xl" />
      ) : settings.isError || !settings.data ? (
        <ErrorState
          title="Insurance settings could not be loaded"
          reference="GDM-INSURANCE-SETTINGS"
          onRetry={() => void settings.refetch()}
          retrying={settings.isFetching}
        />
      ) : view === 'checklist' ? (
        <DocumentChecklist data={settings.data} />
      ) : (
        <CoversAndTerms data={settings.data} />
      )}
      {editing ? (
        <InsurerDialog
          data={data}
          insurer={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
        />
      ) : null}
    </PageShell>
  );
}

function InsurerDialog({
  data,
  insurer,
  onClose,
}: {
  data: InsuranceInsurers;
  insurer: InsuranceInsurer | null;
  onClose: () => void;
}) {
  const [name, setName] = useState(insurer?.name ?? '');
  const [type, setType] = useState<InsurerType>(insurer?.insurer_type ?? 'PRIVATE');
  const [allBranches, setAllBranches] = useState(!insurer?.branch_ids?.length);
  const [branchIds, setBranchIds] = useState<string[]>(insurer?.branch_ids ?? []);
  const [allAddons, setAllAddons] = useState(!insurer?.addons_offered.length);
  const [addons, setAddons] = useState<string[]>(insurer?.addons_offered ?? []);
  const [contactName, setContactName] = useState(insurer?.contact_name ?? '');
  const [contactPhone, setContactPhone] = useState(insurer?.contact_phone ?? '');
  const [contactEmail, setContactEmail] = useState(insurer?.contact_email ?? '');
  const [payout, setPayout] = useState(inputValue(insurer?.payout_percent));
  const [notes, setNotes] = useState(insurer?.notes ?? '');
  const [active, setActive] = useState(insurer?.active ?? true);
  const save = useInsuranceAction(
    saveInsuranceInsurer,
    insurer ? 'Insurer saved' : 'Insurer added',
    onClose,
  );
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={insurer ? `Edit ${insurer.name}` : 'Add an insurer'}
      size="lg"
      submitLabel={insurer ? 'Save' : 'Add insurer'}
      pending={save.isPending}
      submitDisabled={
        name.trim().length < 2 ||
        (!allBranches && branchIds.length === 0) ||
        (!allAddons && addons.length === 0)
      }
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate({
          insurerId: insurer?.id ?? null,
          version: insurer?.version ?? null,
          insurer: {
            name: name.trim(),
            insurer_type: type,
            branch_ids: allBranches ? [] : branchIds,
            addons_offered: allAddons ? [] : addons,
            contact_name: contactName.trim() || null,
            contact_phone: contactPhone.trim() || null,
            contact_email: contactEmail.trim() || null,
            notes: notes.trim() || null,
            payout_percent: numberOrNull(payout),
            active,
          },
        });
      }}
    >
      <FormDialogSection title="Insurer" columns={2}>
        <FormDialogField label="Name" required>
          <Input value={name} maxLength={120} onChange={(event) => setName(event.target.value)} />
        </FormDialogField>
        <FormDialogField label="Type">
          <Select value={type} onValueChange={(value) => setType(value as InsurerType)}>
            <SelectTrigger className="w-full" aria-label="Insurer type">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {insurerTypes.map((value) => (
                <SelectItem key={value} value={value}>
                  {insurerTypeLabels[value]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </FormDialogField>
        <FormDialogField
          label="Payout %"
          hint="What the insurer pays the dealership; only managers see it"
        >
          <Input
            inputMode="decimal"
            value={payout}
            onChange={(event) => setPayout(event.target.value)}
          />
        </FormDialogField>
        <FormDialogCheckbox
          checked={active}
          onCheckedChange={setActive}
          label="Active"
          description="Inactive insurers cannot get new quotes."
        />
      </FormDialogSection>
      <FormDialogSection title="Branches" columns={1}>
        <FormDialogCheckbox
          checked={allBranches}
          onCheckedChange={(value) => {
            setAllBranches(value);
            if (value) setBranchIds([]);
          }}
          label="All branches"
        />
        {!allBranches ? (
          <div className="grid gap-2 sm:grid-cols-2">
            {data.branches.map((branch) => (
              <label key={branch.id} className="flex items-center gap-2 text-sm">
                <Checkbox
                  checked={branchIds.includes(branch.id)}
                  onCheckedChange={(checked) =>
                    setBranchIds((current) =>
                      checked ? [...current, branch.id] : current.filter((id) => id !== branch.id),
                    )
                  }
                />
                {branch.name}
              </label>
            ))}
          </div>
        ) : null}
      </FormDialogSection>
      {data.addons.length ? (
        <FormDialogSection title="Add-ons offered" columns={1}>
          <FormDialogCheckbox
            checked={allAddons}
            onCheckedChange={(value) => {
              setAllAddons(value);
              if (value) setAddons([]);
            }}
            label="All add-ons"
            description="Untick to pick only the add-ons this insurer sells."
          />
          {!allAddons ? (
            <div className="grid gap-2 sm:grid-cols-2">
              {data.addons.map((addon) => (
                <label key={addon.code} className="flex items-center gap-2 text-sm">
                  <Checkbox
                    checked={addons.includes(addon.code)}
                    onCheckedChange={(checked) =>
                      setAddons((current) =>
                        checked
                          ? [...current, addon.code]
                          : current.filter((code) => code !== addon.code),
                      )
                    }
                  />
                  {addon.name}
                </label>
              ))}
            </div>
          ) : null}
        </FormDialogSection>
      ) : null}
      <FormDialogSection title="Contact at the insurer" columns={2}>
        <FormDialogField label="Name" optional>
          <Input
            value={contactName}
            maxLength={120}
            onChange={(event) => setContactName(event.target.value)}
          />
        </FormDialogField>
        <FormDialogField label="Phone" optional>
          <Input
            value={contactPhone}
            maxLength={30}
            onChange={(event) => setContactPhone(event.target.value)}
          />
        </FormDialogField>
        <FormDialogField label="Email" optional>
          <Input
            type="email"
            value={contactEmail}
            maxLength={160}
            onChange={(event) => setContactEmail(event.target.value)}
          />
        </FormDialogField>
        <FormDialogField label="Notes" optional>
          <Textarea
            value={notes}
            maxLength={1000}
            onChange={(event) => setNotes(event.target.value)}
          />
        </FormDialogField>
      </FormDialogSection>
    </FormDialog>
  );
}

type ChecklistRow = InsuranceSettings['document_types'][number];

function DocumentChecklist({ data }: { data: InsuranceSettings }) {
  const [editing, setEditing] = useState<{
    row: ChecklistRow | null;
    group: InsuranceDocGroup;
  } | null>(null);
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      {docGroups.map((group) => {
        const rows = data.document_types
          .filter((row) => row.doc_group === group)
          .sort((a, b) => a.sort_order - b.sort_order);
        return (
          <Card key={group} className="border-slate-200/90 shadow-none">
            <CardContent className="p-4">
              <div className="mb-2 flex items-center justify-between">
                <h3 className="text-sm font-semibold text-heading">{docGroupLabels[group]}</h3>
                {data.is_lead ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-7"
                    onClick={() => setEditing({ row: null, group })}
                  >
                    <Plus className="size-3.5" />
                    Add
                  </Button>
                ) : null}
              </div>
              {rows.length === 0 ? (
                <p className="rounded-md border border-dashed py-6 text-center text-xs text-muted-foreground">
                  No checklist items yet.
                </p>
              ) : (
                <ul className="divide-y divide-slate-100">
                  {rows.map((row) => (
                    <li
                      key={row.id}
                      className={cn(
                        'flex items-center gap-2 py-2 text-sm',
                        !row.active && 'opacity-50',
                      )}
                    >
                      <span className="w-8 text-[11px] tabular-nums text-muted-foreground">
                        {row.sort_order}
                      </span>
                      <span className="flex-1 text-heading">{row.name}</span>
                      <Badge variant={row.required ? 'info' : 'secondary'} className="text-[10px]">
                        {row.required ? 'Needed' : 'If available'}
                      </Badge>
                      {!row.active ? (
                        <Badge variant="secondary" className="text-[10px]">
                          off
                        </Badge>
                      ) : null}
                      {data.is_lead ? (
                        <Button
                          variant="ghost"
                          size="sm"
                          className="h-7"
                          onClick={() => setEditing({ row, group })}
                        >
                          Edit
                        </Button>
                      ) : null}
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>
        );
      })}
      <p className="text-xs text-muted-foreground min-w-0 lg:col-span-2">
        New cases get this list for their buyer type. Cases already open keep their own list; add a
        document on the case if an insurer asks for more.
      </p>
      {editing ? (
        <ChecklistDialog
          row={editing.row}
          group={editing.group}
          nextOrder={
            (data.document_types.filter((row) => row.doc_group === editing.group).length + 1) * 10
          }
          onClose={() => setEditing(null)}
        />
      ) : null}
    </div>
  );
}

function ChecklistDialog({
  row,
  group,
  nextOrder,
  onClose,
}: {
  row: ChecklistRow | null;
  group: InsuranceDocGroup;
  nextOrder: number;
  onClose: () => void;
}) {
  const [name, setName] = useState(row?.name ?? '');
  const [required, setRequired] = useState(row?.required ?? true);
  const [order, setOrder] = useState(String(row?.sort_order ?? nextOrder));
  const [active, setActive] = useState(row?.active ?? true);
  const save = useInsuranceAction(saveInsuranceDocumentType, 'Checklist saved', onClose);
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={row ? `Edit ${row.name}` : `Add a document for ${docGroupLabels[group]}`}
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
          sortOrder: Number(order) || nextOrder,
          active,
        });
      }}
    >
      <FormDialogSection title="Document" columns={2}>
        <FormDialogField label="Name" required className="sm:col-span-2">
          <Input value={name} maxLength={120} onChange={(event) => setName(event.target.value)} />
        </FormDialogField>
        <FormDialogField label="Order" hint="Lower comes first">
          <Input
            inputMode="numeric"
            value={order}
            onChange={(event) => setOrder(event.target.value)}
          />
        </FormDialogField>
        <FormDialogCheckbox
          checked={required}
          onCheckedChange={setRequired}
          label="Needed before the proposal"
        />
        <FormDialogCheckbox
          checked={active}
          onCheckedChange={setActive}
          label="In use"
          description="Off: not added to new cases."
        />
      </FormDialogSection>
    </FormDialog>
  );
}

type CoverRow = InsuranceSettings['covers'][number];

function CoversAndTerms({ data }: { data: InsuranceSettings }) {
  const [editing, setEditing] = useState<CoverRow | 'new' | null>(null);
  const [termsOpen, setTermsOpen] = useState(false);
  const covers = [...data.covers].sort(
    (a, b) =>
      (a.kind === b.kind ? 0 : a.kind === 'SECTION' ? -1 : 1) || a.sort_order - b.sort_order,
  );
  const nextOrder =
    Math.max(0, ...data.covers.filter((cover) => cover.kind === 'ADDON').map((c) => c.sort_order)) +
    10;
  return (
    <div className="grid gap-4 lg:grid-cols-[2fr_1fr]">
      <Card className="sales-consultant-list-card overflow-hidden border-slate-200/90 shadow-none">
        <CardContent className="p-0">
          <div className="flex items-center justify-between border-b border-slate-100 px-4 py-3">
            <div>
              <h3 className="text-sm font-semibold text-heading">Covers</h3>
              <p className="text-xs text-muted-foreground">
                The four policy sections and the add-ons offered on quotes.
              </p>
            </div>
            {data.is_lead ? (
              <Button size="sm" variant="outline" onClick={() => setEditing('new')}>
                <Plus className="size-3.5" />
                Add add-on
              </Button>
            ) : null}
          </div>
          {covers.length === 0 ? (
            <p className="m-4 rounded-md border border-dashed p-6 text-center text-sm text-muted-foreground">
              No covers set up yet.
            </p>
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Cover</TableHead>
                    <TableHead>Code</TableHead>
                    <TableHead>Kind</TableHead>
                    <TableHead>Mandatory</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead className="text-right">Order</TableHead>
                    <TableHead className="w-20" />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {covers.map((cover) => (
                    <TableRow key={cover.id} className={cn(!cover.active && 'opacity-60')}>
                      <TableCell className="max-w-72">
                        <span className="block font-medium text-heading">{cover.name}</span>
                        {cover.description ? (
                          <span
                            className="block truncate text-[11px] text-muted-foreground"
                            title={cover.description}
                          >
                            {cover.description}
                          </span>
                        ) : null}
                      </TableCell>
                      <TableCell className="font-mono text-[11px] text-muted-foreground">
                        {cover.code}
                      </TableCell>
                      <TableCell className="text-xs">
                        {cover.kind === 'SECTION' ? 'Section' : 'Add-on'}
                      </TableCell>
                      <TableCell>
                        {cover.mandatory ? (
                          <Badge variant="info" className="rounded px-2 py-0 text-[11px]">
                            Required
                          </Badge>
                        ) : (
                          <span className="text-xs text-muted-foreground">Optional</span>
                        )}
                      </TableCell>
                      <TableCell>
                        <Badge
                          variant={cover.active ? 'success' : 'secondary'}
                          className="rounded px-2 py-0 text-[11px]"
                        >
                          {cover.active ? 'Active' : 'Off'}
                        </Badge>
                      </TableCell>
                      <TableCell className="text-right tabular-nums">{cover.sort_order}</TableCell>
                      <TableCell>
                        {data.is_lead ? (
                          <Button
                            variant="ghost"
                            size="sm"
                            className="h-7"
                            onClick={() => setEditing(cover)}
                          >
                            Edit
                          </Button>
                        ) : null}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>
      <Card className="h-fit border-slate-200/90 shadow-none">
        <CardContent className="space-y-3 p-4">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-semibold text-heading">Policy terms</h3>
            {data.is_lead ? (
              <Button variant="ghost" size="sm" className="h-7" onClick={() => setTermsOpen(true)}>
                <Pencil className="size-3.5" />
                Edit
              </Button>
            ) : null}
          </div>
          <dl className="grid gap-2 text-sm">
            <div className="flex justify-between gap-3">
              <dt className="text-muted-foreground">Third-party term</dt>
              <dd className="tabular-nums text-heading">{years(data.terms.tp_term_years)}</dd>
            </div>
            <div className="flex justify-between gap-3">
              <dt className="text-muted-foreground">Own-damage term</dt>
              <dd className="tabular-nums text-heading">{years(data.terms.od_term_years)}</dd>
            </div>
            <div className="flex justify-between gap-3">
              <dt className="text-muted-foreground">Renewal window</dt>
              <dd className="tabular-nums text-heading">{data.terms.renewal_window_days} days</dd>
            </div>
          </dl>
          <p className="text-xs text-muted-foreground">
            New-car policies default to these terms. Renewals show up this many days before the
            own-damage cover ends. Sources differ on 3 or 4 years third-party for a new car; confirm
            with your insurer.
          </p>
        </CardContent>
      </Card>
      {editing ? (
        <CoverDialog
          cover={editing === 'new' ? null : editing}
          nextOrder={nextOrder}
          onClose={() => setEditing(null)}
        />
      ) : null}
      {termsOpen ? <TermsDialog data={data} onClose={() => setTermsOpen(false)} /> : null}
    </div>
  );
}

function years(value: number) {
  return `${value} ${value === 1 ? 'year' : 'years'}`;
}

function CoverDialog({
  cover,
  nextOrder,
  onClose,
}: {
  cover: CoverRow | null;
  nextOrder: number;
  onClose: () => void;
}) {
  const [name, setName] = useState(cover?.name ?? '');
  const [description, setDescription] = useState(cover?.description ?? '');
  const [order, setOrder] = useState(String(cover?.sort_order ?? nextOrder));
  const [active, setActive] = useState(cover?.active ?? true);
  const [mandatory, setMandatory] = useState(cover?.mandatory ?? false);
  const locked = cover?.code === 'SECTION_TP';
  const save = useInsuranceAction(
    saveInsuranceCoverOption,
    cover ? 'Cover saved' : 'Add-on added',
    onClose,
  );
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={cover ? `Edit ${cover.name}` : 'Add an add-on'}
      description={
        locked
          ? 'Third-party liability (Section I) is required by law, so it is always on and required.'
          : undefined
      }
      size="md"
      submitLabel={cover ? 'Save' : 'Add add-on'}
      pending={save.isPending}
      submitDisabled={name.trim().length < 2}
      onSubmit={(event) => {
        event.preventDefault();
        const base = {
          name: name.trim(),
          description: description.trim() || null,
          sort_order: Number(order) || nextOrder,
        };
        if (!cover) {
          save.mutate({ option: base });
          return;
        }
        save.mutate({
          optionId: cover.id,
          version: cover.version,
          option: locked
            ? base
            : {
                ...base,
                active,
                ...(cover.kind === 'SECTION' ? { mandatory } : {}),
              },
        });
      }}
    >
      <FormDialogSection title={cover?.kind === 'SECTION' ? 'Section' : 'Add-on'} columns={2}>
        <FormDialogField label="Name" required className="sm:col-span-2">
          <Input
            value={name}
            maxLength={120}
            placeholder="e.g. Zero depreciation"
            onChange={(event) => setName(event.target.value)}
          />
        </FormDialogField>
        <FormDialogField label="What it covers" optional className="sm:col-span-2">
          <Textarea
            value={description}
            maxLength={500}
            onChange={(event) => setDescription(event.target.value)}
          />
        </FormDialogField>
        <FormDialogField label="Order" hint="Lower comes first">
          <Input
            inputMode="numeric"
            value={order}
            onChange={(event) => setOrder(event.target.value)}
          />
        </FormDialogField>
        {cover ? (
          <FormDialogCheckbox
            checked={locked ? true : active}
            onCheckedChange={setActive}
            disabled={locked}
            label="In use"
            description="Off: not offered on new quotes."
          />
        ) : null}
        {cover?.kind === 'SECTION' ? (
          <FormDialogCheckbox
            checked={locked ? true : mandatory}
            onCheckedChange={setMandatory}
            disabled={locked}
            label="Required on every policy"
          />
        ) : null}
      </FormDialogSection>
    </FormDialog>
  );
}

function TermsDialog({ data, onClose }: { data: InsuranceSettings; onClose: () => void }) {
  const [tp, setTp] = useState(String(data.terms.tp_term_years));
  const [od, setOd] = useState(String(data.terms.od_term_years));
  const [windowDays, setWindowDays] = useState(String(data.terms.renewal_window_days));
  const save = useInsuranceAction(saveInsuranceSettings, 'Policy terms saved', onClose);
  const tpYears = numberOrNull(tp);
  const odYears = numberOrNull(od);
  const days = numberOrNull(windowDays);
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title="Policy terms"
      description="Sources differ on 3 or 4 years third-party for a new car; confirm with your insurer."
      size="md"
      submitLabel="Save terms"
      pending={save.isPending}
      submitDisabled={tpYears === null || odYears === null || days === null}
      onSubmit={(event) => {
        event.preventDefault();
        if (tpYears === null || odYears === null || days === null) return;
        save.mutate({
          version: data.terms.version,
          settings: {
            tp_term_years: Math.round(tpYears),
            od_term_years: Math.round(odYears),
            renewal_window_days: Math.round(days),
          },
        });
      }}
    >
      <FormDialogSection title="Terms" columns={2}>
        <FormDialogField label="Third-party term (years)" hint="1 to 5">
          <Input inputMode="numeric" value={tp} onChange={(event) => setTp(event.target.value)} />
        </FormDialogField>
        <FormDialogField label="Own-damage term (years)" hint="1 to 5">
          <Input inputMode="numeric" value={od} onChange={(event) => setOd(event.target.value)} />
        </FormDialogField>
        <FormDialogField
          label="Renewal window (days)"
          hint="15 to 120; renewals appear this long before the cover ends"
        >
          <Input
            inputMode="numeric"
            value={windowDays}
            onChange={(event) => setWindowDays(event.target.value)}
          />
        </FormDialogField>
      </FormDialogSection>
    </FormDialog>
  );
}
