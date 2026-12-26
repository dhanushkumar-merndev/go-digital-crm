'use client';

import { useQuery } from '@tanstack/react-query';
import { Building2, Pencil, Plus, Search, X } from 'lucide-react';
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
import { DatePickerInput } from '@/components/ui/date-picker-input';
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
  applicantTypeLabels,
  fetchFinanceDocumentTypes,
  fetchFinanceLenders,
  lenderTypeLabels,
  saveFinanceDocumentType,
  saveFinanceLender,
  saveFinanceLenderScheme,
  type FinanceDocumentTypes,
  type FinanceLender,
  type FinanceLenders,
  type FinanceScheme,
} from './finance-api';
import { dateOnly, inputValue, numberOrNull, useFinanceAction } from './finance-case-shared';

type View = 'lenders' | 'checklist';

export function FinanceLendersPage({ spec }: { spec: PageSpec }) {
  const session = useWorkspaceSession();
  const scope = workspaceQueryScope(session);
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const [view, setView] = useState<View>(
    searchParams.get('view') === 'checklist' ? 'checklist' : 'lenders',
  );
  const [showInactive, setShowInactive] = useState(false);
  const [lenderSearch, setLenderSearch] = useState('');
  const lenders = useQuery({
    queryKey: ['finance-lenders', ...scope, showInactive],
    queryFn: ({ signal }) => fetchFinanceLenders(showInactive, signal),
    retry: retryRpcRead,
  });
  const documents = useQuery({
    queryKey: ['finance-lenders', ...scope, 'document-types'],
    queryFn: ({ signal }) => fetchFinanceDocumentTypes(signal),
    enabled: view === 'checklist',
    retry: retryRpcRead,
  });
  const [editing, setEditing] = useState<FinanceLender | 'new' | null>(null);
  const [schemesFor, setSchemesFor] = useState<FinanceLender | null>(null);
  const [schemeEdit, setSchemeEdit] = useState<{
    lender: FinanceLender;
    scheme: FinanceScheme | null;
  } | null>(null);

  const header = <PageHeader spec={{ ...spec, primaryAction: undefined }} />;
  if (lenders.isPending)
    return (
      <PageShell>
        {header}
        <Skeleton className="h-10 rounded-lg" />
        <Skeleton className="h-96 rounded-xl" />
      </PageShell>
    );
  if (lenders.isError || !lenders.data)
    return (
      <PageShell>
        {header}
        <ErrorState
          title="Lenders could not be loaded"
          reference="GDM-FINANCE-LENDERS"
          onRetry={() => void lenders.refetch()}
        />
      </PageShell>
    );
  const data = lenders.data;
  const lead = data.is_lead;
  const query = lenderSearch.trim().toLowerCase();
  const visibleLenders = query
    ? data.rows.filter(
        (lender) =>
          lender.name.toLowerCase().includes(query) ||
          (lender.branch_names ?? '').toLowerCase().includes(query) ||
          (lender.contact_name ?? '').toLowerCase().includes(query),
      )
    : data.rows;

  return (
    <PageShell>
      {header}
      <UnderlineTabs
        ariaLabel="Lender pages"
        value={view}
        onValueChange={(next) => {
          setView(next);
          replaceQueryString(pathname, next === 'lenders' ? '' : `view=${next}`);
        }}
        tabs={[
          { value: 'lenders', label: 'Lenders', count: data.rows.length },
          { value: 'checklist', label: 'Document checklist' },
        ]}
        rightSlot={
          view === 'lenders' ? (
            <>
              <div className="relative w-52">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input
                  value={lenderSearch}
                  onChange={(event) => setLenderSearch(event.target.value)}
                  placeholder="Filter lenders…"
                  aria-label="Filter lenders"
                  className="h-8 bg-white pr-7 pl-8 text-xs"
                />
                {lenderSearch ? (
                  <button
                    type="button"
                    aria-label="Clear lender filter"
                    onClick={() => setLenderSearch('')}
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
                Show switched-off lenders
              </label>
              {lead ? (
                <Button size="sm" onClick={() => setEditing('new')}>
                  <Plus className="size-3.5" />
                  Add lender
                </Button>
              ) : null}
            </>
          ) : null
        }
      />
      {view === 'lenders' ? (
        <Card className="sales-consultant-list-card overflow-hidden border-slate-200/90 shadow-none">
          <CardContent className="p-0">
            {visibleLenders.length === 0 ? (
              <EmptyState
                bare
                className="m-4"
                icon={Building2}
                title={query ? 'No matching lenders' : 'No lenders yet'}
                description={
                  query
                    ? 'Try clearing the filter or showing switched-off lenders.'
                    : lead
                      ? 'Add the banks and NBFCs your desk works with.'
                      : 'Ask your Finance Manager to add them.'
                }
              />
            ) : (
              <div className="overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Lender</TableHead>
                      <TableHead>Branches</TableHead>
                      <TableHead>Contact</TableHead>
                      {lead ? <TableHead className="text-right">Payout</TableHead> : null}
                      <TableHead className="text-right">Applications</TableHead>
                      <TableHead className="text-right">Approved</TableHead>
                      <TableHead className="text-right">Days to decide</TableHead>
                      <TableHead>Schemes</TableHead>
                      <TableHead className="w-24" />
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {visibleLenders.map((lender) => (
                      <TableRow key={lender.id} className={cn(!lender.active && 'opacity-60')}>
                        <TableCell>
                          <span className="block font-medium text-heading">{lender.name}</span>
                          <span className="block text-[11px] text-muted-foreground">
                            {lenderTypeLabels[lender.lender_type]}
                            {!lender.active ? ' · switched off' : ''}
                          </span>
                        </TableCell>
                        <TableCell className="max-w-44 truncate text-xs">
                          {lender.branch_names ?? 'All branches'}
                        </TableCell>
                        <TableCell className="text-xs">
                          {lender.contact_name ?? '—'}
                          {lender.contact_phone ? (
                            <span className="block text-muted-foreground">
                              {lender.contact_phone}
                            </span>
                          ) : null}
                        </TableCell>
                        {lead ? (
                          <TableCell className="text-right tabular-nums">
                            {lender.payout_percent === null ? '—' : `${lender.payout_percent}%`}
                          </TableCell>
                        ) : null}
                        <TableCell className="text-right tabular-nums">
                          {lender.applications}
                        </TableCell>
                        <TableCell className="text-right tabular-nums">
                          {lender.approval_rate === null ? '—' : `${lender.approval_rate}%`}
                          <span className="block text-[11px] text-muted-foreground">
                            {lender.approved} yes · {lender.rejected} no
                          </span>
                        </TableCell>
                        <TableCell className="text-right tabular-nums">
                          {lender.avg_days_to_decide ?? '—'}
                        </TableCell>
                        <TableCell className="text-xs">
                          <button
                            type="button"
                            className="text-primary hover:underline"
                            onClick={() => setSchemesFor(lender)}
                          >
                            {
                              lender.schemes.filter((scheme) => scheme.active && !scheme.expired)
                                .length
                            }{' '}
                            live
                          </button>
                        </TableCell>
                        <TableCell>
                          {lead ? (
                            <Button
                              variant="ghost"
                              size="sm"
                              className="h-7"
                              onClick={() => setEditing(lender)}
                            >
                              <Pencil className="size-3.5" />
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
      ) : documents.isPending ? (
        <Skeleton className="h-96 rounded-xl" />
      ) : documents.isError || !documents.data ? (
        <ErrorState
          title="The checklist could not be loaded"
          onRetry={() => void documents.refetch()}
        />
      ) : (
        <DocumentChecklist data={documents.data} />
      )}
      {editing ? (
        <LenderDialog
          data={data}
          lender={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
        />
      ) : null}
      {schemesFor && !schemeEdit ? (
        <SchemesDialog
          data={data}
          lender={data.rows.find((row) => row.id === schemesFor.id) ?? schemesFor}
          editable={lead}
          onEdit={(scheme) => setSchemeEdit({ lender: schemesFor, scheme })}
          onClose={() => setSchemesFor(null)}
        />
      ) : null}
      {schemeEdit ? (
        <SchemeDialog
          data={data}
          lender={schemeEdit.lender}
          scheme={schemeEdit.scheme}
          onClose={() => setSchemeEdit(null)}
        />
      ) : null}
    </PageShell>
  );
}

function LenderDialog({
  data,
  lender,
  onClose,
}: {
  data: FinanceLenders;
  lender: FinanceLender | null;
  onClose: () => void;
}) {
  const [name, setName] = useState(lender?.name ?? '');
  const [type, setType] = useState<FinanceLender['lender_type']>(lender?.lender_type ?? 'BANK');
  const [allBranches, setAllBranches] = useState(!lender?.branch_ids);
  const [branchIds, setBranchIds] = useState<string[]>(lender?.branch_ids ?? []);
  const [contactName, setContactName] = useState(lender?.contact_name ?? '');
  const [contactPhone, setContactPhone] = useState(lender?.contact_phone ?? '');
  const [contactEmail, setContactEmail] = useState(lender?.contact_email ?? '');
  const [payout, setPayout] = useState(inputValue(lender?.payout_percent));
  const [notes, setNotes] = useState(lender?.notes ?? '');
  const [active, setActive] = useState(lender?.active ?? true);
  const save = useFinanceAction(
    saveFinanceLender,
    lender ? 'Lender saved' : 'Lender added',
    onClose,
  );
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={lender ? `Edit ${lender.name}` : 'Add a lender'}
      size="lg"
      submitLabel={lender ? 'Save' : 'Add lender'}
      pending={save.isPending}
      submitDisabled={name.trim().length < 2 || (!allBranches && branchIds.length === 0)}
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate({
          lenderId: lender?.id ?? null,
          version: lender?.version ?? null,
          lender: {
            name: name.trim(),
            lender_type: type,
            branch_ids: allBranches ? [] : branchIds,
            contact_name: contactName,
            contact_phone: contactPhone,
            contact_email: contactEmail,
            payout_percent: payout,
            notes,
            active,
          },
        });
      }}
    >
      <FormDialogSection title="Lender" columns={2}>
        <FormDialogField label="Name" required>
          <Input value={name} maxLength={120} onChange={(event) => setName(event.target.value)} />
        </FormDialogField>
        <FormDialogField label="Type">
          <Select value={type} onValueChange={(value) => setType(value as typeof type)}>
            <SelectTrigger className="w-full" aria-label="Lender type">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {(Object.keys(lenderTypeLabels) as Array<FinanceLender['lender_type']>).map(
                (value) => (
                  <SelectItem key={value} value={value}>
                    {lenderTypeLabels[value]}
                  </SelectItem>
                ),
              )}
            </SelectContent>
          </Select>
        </FormDialogField>
        <FormDialogField
          label="Payout %"
          hint="What the lender pays the dealership; only managers see it"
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
          description="Switched-off lenders cannot get new applications."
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
      <FormDialogSection title="Contact at the lender" columns={2}>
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

function SchemesDialog({
  data,
  lender,
  editable,
  onEdit,
  onClose,
}: {
  data: FinanceLenders;
  lender: FinanceLender;
  editable: boolean;
  onEdit: (scheme: FinanceScheme | null) => void;
  onClose: () => void;
}) {
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={`${lender.name} schemes`}
      description="Special rates offered for a period or for certain models. Ended schemes are not offered when applying."
      size="lg"
      submitLabel="Done"
      onSubmit={(event) => {
        event.preventDefault();
        onClose();
      }}
      footerExtra={
        editable ? (
          <Button type="button" variant="outline" onClick={() => onEdit(null)}>
            <Plus className="size-3.5" />
            Add scheme
          </Button>
        ) : null
      }
    >
      {lender.schemes.length === 0 ? (
        <p className="rounded-md border border-dashed p-6 text-center text-sm text-muted-foreground">
          No schemes for this lender.
        </p>
      ) : (
        <div className="overflow-x-auto rounded-lg border border-slate-200/80">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Scheme</TableHead>
                <TableHead>Rate</TableHead>
                <TableHead>Max tenure</TableHead>
                <TableHead>Valid till</TableHead>
                <TableHead />
              </TableRow>
            </TableHeader>
            <TableBody>
              {lender.schemes.map((scheme) => (
                <TableRow
                  key={scheme.id}
                  className={cn((!scheme.active || scheme.expired) && 'opacity-60')}
                >
                  <TableCell className="font-medium text-heading">
                    {scheme.name}
                    {scheme.expired ? (
                      <Badge variant="secondary" className="ml-2 text-[10px]">
                        ended
                      </Badge>
                    ) : null}
                    {!scheme.active ? (
                      <Badge variant="secondary" className="ml-2 text-[10px]">
                        off
                      </Badge>
                    ) : null}
                    {scheme.model_ids?.length ? (
                      <span className="block text-[11px] font-normal text-muted-foreground">
                        {scheme.model_ids
                          .map((id) => data.models.find((model) => model.id === id)?.name)
                          .filter(Boolean)
                          .join(', ')}
                      </span>
                    ) : null}
                  </TableCell>
                  <TableCell>
                    {scheme.interest_rate === null ? '—' : `${scheme.interest_rate}%`}
                  </TableCell>
                  <TableCell>
                    {scheme.max_tenure_months ? `${scheme.max_tenure_months} mo` : '—'}
                  </TableCell>
                  <TableCell>
                    {scheme.valid_until ? dateOnly(scheme.valid_until) : 'No end'}
                  </TableCell>
                  <TableCell>
                    {editable ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-7"
                        onClick={() => onEdit(scheme)}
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
    </FormDialog>
  );
}

function SchemeDialog({
  data,
  lender,
  scheme,
  onClose,
}: {
  data: FinanceLenders;
  lender: FinanceLender;
  scheme: FinanceScheme | null;
  onClose: () => void;
}) {
  const [name, setName] = useState(scheme?.name ?? '');
  const [rate, setRate] = useState(inputValue(scheme?.interest_rate));
  const [tenure, setTenure] = useState(inputValue(scheme?.max_tenure_months));
  const [validUntil, setValidUntil] = useState(scheme?.valid_until ?? '');
  const [models, setModels] = useState<string[]>(scheme?.model_ids ?? []);
  const [notes, setNotes] = useState(scheme?.notes ?? '');
  const [active, setActive] = useState(scheme?.active ?? true);
  const save = useFinanceAction(saveFinanceLenderScheme, 'Scheme saved', onClose);
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={scheme ? `Edit ${scheme.name}` : `New ${lender.name} scheme`}
      size="md"
      submitLabel="Save scheme"
      pending={save.isPending}
      submitDisabled={name.trim().length < 2}
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate({
          schemeId: scheme?.id ?? null,
          version: scheme?.version ?? null,
          lenderId: lender.id,
          scheme: {
            name: name.trim(),
            interest_rate: numberOrNull(rate),
            max_tenure_months: numberOrNull(tenure),
            valid_until: validUntil || null,
            model_ids: models,
            notes,
            active,
          },
        });
      }}
    >
      <FormDialogSection title="Scheme" columns={2}>
        <FormDialogField label="Name" required>
          <Input
            value={name}
            maxLength={120}
            placeholder="e.g. Festive 8.25%"
            onChange={(event) => setName(event.target.value)}
          />
        </FormDialogField>
        <FormDialogField label="Rate %" optional>
          <Input
            inputMode="decimal"
            value={rate}
            onChange={(event) => setRate(event.target.value)}
          />
        </FormDialogField>
        <FormDialogField label="Max tenure (months)" optional>
          <Input
            inputMode="numeric"
            value={tenure}
            onChange={(event) => setTenure(event.target.value)}
          />
        </FormDialogField>
        <FormDialogField label="Valid till" optional>
          <DatePickerInput
            value={validUntil}
            clearable
            onChange={setValidUntil}
            aria-label="Valid till"
          />
        </FormDialogField>
        <FormDialogField label="Notes" optional className="sm:col-span-2">
          <Textarea
            value={notes}
            maxLength={500}
            onChange={(event) => setNotes(event.target.value)}
          />
        </FormDialogField>
        <FormDialogCheckbox checked={active} onCheckedChange={setActive} label="Active" />
      </FormDialogSection>
      {data.models.length ? (
        <FormDialogSection title="Only for these models (none = every model)" columns={1}>
          <div className="grid gap-2 sm:grid-cols-3">
            {data.models.map((model) => (
              <label key={model.id} className="flex items-center gap-2 text-sm">
                <Checkbox
                  checked={models.includes(model.id)}
                  onCheckedChange={(checked) =>
                    setModels((current) =>
                      checked ? [...current, model.id] : current.filter((id) => id !== model.id),
                    )
                  }
                />
                {model.name}
              </label>
            ))}
          </div>
        </FormDialogSection>
      ) : null}
    </FormDialog>
  );
}

const checklistTypes = ['SALARIED', 'SELF_EMPLOYED', 'COMPANY', 'CO_APPLICANT'] as const;
type ChecklistRow = FinanceDocumentTypes['rows'][number];

function DocumentChecklist({ data }: { data: FinanceDocumentTypes }) {
  const [editing, setEditing] = useState<{ row: ChecklistRow | null; type: string } | null>(null);
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      {checklistTypes.map((type) => {
        const rows = data.rows
          .filter((row) => row.applicant_type === type)
          .sort((a, b) => a.sort_order - b.sort_order);
        return (
          <Card key={type} className="border-slate-200/90 shadow-none">
            <CardContent className="p-4">
              <div className="mb-2 flex items-center justify-between">
                <h3 className="text-sm font-semibold text-heading">{applicantTypeLabels[type]}</h3>
                {data.is_lead ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-7"
                    onClick={() => setEditing({ row: null, type })}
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
                          onClick={() => setEditing({ row, type })}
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
        New cases get this list for their applicant type. Cases already open keep their own list;
        add a document on the case if a lender asks for more.
      </p>
      {editing ? (
        <ChecklistDialog
          row={editing.row}
          type={editing.type}
          nextOrder={
            (data.rows.filter((row) => row.applicant_type === editing.type).length + 1) * 10
          }
          onClose={() => setEditing(null)}
        />
      ) : null}
    </div>
  );
}

function ChecklistDialog({
  row,
  type,
  nextOrder,
  onClose,
}: {
  row: ChecklistRow | null;
  type: string;
  nextOrder: number;
  onClose: () => void;
}) {
  const [name, setName] = useState(row?.name ?? '');
  const [required, setRequired] = useState(row?.required ?? true);
  const [order, setOrder] = useState(String(row?.sort_order ?? nextOrder));
  const [active, setActive] = useState(row?.active ?? true);
  const save = useFinanceAction(saveFinanceDocumentType, 'Checklist saved', onClose);
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={
        row
          ? `Edit ${row.name}`
          : `Add a document for ${applicantTypeLabels[type as keyof typeof applicantTypeLabels]}`
      }
      size="md"
      submitLabel="Save"
      pending={save.isPending}
      submitDisabled={name.trim().length < 2}
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate({
          typeId: row?.id ?? null,
          version: row?.version ?? null,
          applicantType: type,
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
          label="Needed before applying"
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
