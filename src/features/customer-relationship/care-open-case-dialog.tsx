'use client';

import { useQuery } from '@tanstack/react-query';
import { Search } from 'lucide-react';
import { useState } from 'react';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { FormDialog, FormDialogField, FormDialogSection } from '@/components/shared/form-dialog';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { useDebouncedValue } from '@/hooks/use-debounced-value';
import { cn } from '@/lib/utils';
import {
  careErrorText,
  caseCategories,
  caseChannelLabels,
  casePriorities,
  casePriorityLabels,
  caseTypeLabels,
  caseTypes,
  departmentLabels,
  departments,
  fetchCareCustomerOptions,
  manualCaseChannels,
  openCareCase,
  type CareCaseChannel,
  type CareCasePriority,
  type CareCaseType,
  type CareCustomerOption,
  type CareDepartment,
} from './customer-relationship-api';
import { complaintSavedText, useCareAction } from './customer-relationship-shared';

/**
 * Log a complaint or query a customer raised by phone, walk-in, WhatsApp or email. The case is
 * tied to the customer's booking (their car); it is yours once saved.
 */
export function OpenCareCaseDialog({
  onClose,
  onCreated,
  initial,
}: {
  onClose: () => void;
  onCreated: (caseId: string) => void;
  initial?: CareCustomerOption;
}) {
  const session = useWorkspaceSession();
  const [searchText, setSearchText] = useState('');
  const search = useDebouncedValue(searchText, 300);
  const [picked, setPicked] = useState<CareCustomerOption | null>(initial ?? null);
  const [caseType, setCaseType] = useState<CareCaseType>('COMPLAINT');
  const [channel, setChannel] = useState<CareCaseChannel>('CALL');
  const [category, setCategory] = useState('');
  const [priority, setPriority] = useState<CareCasePriority>('NORMAL');
  const [department, setDepartment] = useState<CareDepartment | ''>('');
  const [subject, setSubject] = useState('');
  const [description, setDescription] = useState('');
  const [requestId] = useState(() => crypto.randomUUID());
  const options = useQuery({
    queryKey: ['care-customer-options', ...workspaceQueryScope(session), search],
    queryFn: ({ signal }) => fetchCareCustomerOptions(search, signal),
    enabled: !picked && search.trim().length >= 2,
  });
  const open = useCareAction(
    openCareCase,
    (input, result) =>
      complaintSavedText('Case opened', input.complaint.department, result.department_sent),
    (result) => onCreated(result.id),
  );
  const ready = Boolean(picked) && subject.trim().length >= 3 && description.trim().length >= 5;
  return (
    <FormDialog
      open
      onOpenChange={(value) => !value && onClose()}
      title="Log a complaint or query"
      description="For something the customer raised outside a follow-up call. The deadline follows the priority."
      size="lg"
      submitLabel="Open case"
      pendingLabel="Opening…"
      pending={open.isPending}
      submitDisabled={!ready}
      error={open.isError ? careErrorText(open.error) : undefined}
      onSubmit={(event) => {
        event.preventDefault();
        if (!picked) return;
        open.mutate({
          customerId: picked.customer_id,
          bookingId: picked.booking_id,
          requestId,
          complaint: {
            case_type: caseType,
            channel,
            category: category || undefined,
            priority,
            department: department || null,
            subject: subject.trim(),
            description: description.trim(),
          },
        });
      }}
    >
      <FormDialogSection title="Customer" columns={1}>
        {picked ? (
          <div className="flex items-center justify-between gap-3 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-sm">
            <span className="min-w-0">
              <span className="block truncate font-medium text-heading">
                {picked.customer_name}
              </span>
              <span className="block truncate text-xs text-muted-foreground">
                {[picked.phone, picked.booking_number, picked.vehicle].filter(Boolean).join(' · ')}
              </span>
            </span>
            {initial ? null : (
              <button
                type="button"
                className="shrink-0 text-xs font-medium text-primary hover:underline"
                onClick={() => setPicked(null)}
              >
                Change
              </button>
            )}
          </div>
        ) : (
          <FormDialogField label="Find the customer" required>
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                className="pl-8"
                placeholder="Name, phone or booking number"
                value={searchText}
                onChange={(event) => setSearchText(event.target.value)}
                autoFocus
              />
            </div>
            {search.trim().length >= 2 ? (
              <ul className="mt-2 max-h-56 overflow-y-auto rounded-lg border border-slate-200 bg-white">
                {options.isPending ? (
                  <li className="px-3 py-2 text-xs text-muted-foreground">Searching…</li>
                ) : (options.data ?? []).length === 0 ? (
                  <li className="px-3 py-2 text-xs text-muted-foreground">
                    No customer with a booking in your branches matches.
                  </li>
                ) : (
                  (options.data ?? []).map((option) => (
                    <li key={`${option.customer_id}:${option.booking_id ?? ''}`}>
                      <button
                        type="button"
                        onClick={() => setPicked(option)}
                        className={cn(
                          'w-full px-3 py-2 text-left text-sm hover:bg-slate-50',
                          'border-b border-slate-100 last:border-0',
                        )}
                      >
                        <span className="block font-medium text-heading">
                          {option.customer_name}
                        </span>
                        <span className="block text-xs text-muted-foreground">
                          {[option.phone, option.booking_number, option.vehicle]
                            .filter(Boolean)
                            .join(' · ')}
                        </span>
                      </button>
                    </li>
                  ))
                )}
              </ul>
            ) : null}
          </FormDialogField>
        )}
      </FormDialogSection>
      <FormDialogSection title="The case" columns={2}>
        <FormDialogField label="Type" required>
          <Select value={caseType} onValueChange={(value) => setCaseType(value as CareCaseType)}>
            <SelectTrigger className="w-full [&>span]:truncate" aria-label="Type">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {caseTypes.map((value) => (
                <SelectItem key={value} value={value}>
                  {caseTypeLabels[value]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </FormDialogField>
        <FormDialogField label="How it came in" required>
          <Select value={channel} onValueChange={(value) => setChannel(value as CareCaseChannel)}>
            <SelectTrigger className="w-full [&>span]:truncate" aria-label="How it came in">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {manualCaseChannels.map((value) => (
                <SelectItem key={value} value={value}>
                  {caseChannelLabels[value]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </FormDialogField>
        <FormDialogField label="What it is about" optional>
          <Select
            value={category || 'none'}
            onValueChange={(value) => setCategory(value === 'none' ? '' : value)}
          >
            <SelectTrigger className="w-full [&>span]:truncate" aria-label="What it is about">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="none">Not sure yet</SelectItem>
              {caseCategories.map((value) => (
                <SelectItem key={value} value={value}>
                  {value}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </FormDialogField>
        <FormDialogField label="Priority" required>
          <Select
            value={priority}
            onValueChange={(value) => setPriority(value as CareCasePriority)}
          >
            <SelectTrigger className="w-full [&>span]:truncate" aria-label="Priority">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {casePriorities.map((value) => (
                <SelectItem key={value} value={value}>
                  {casePriorityLabels[value]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </FormDialogField>
        <FormDialogField label="Department to act" optional>
          <Select
            value={department || 'none'}
            onValueChange={(value) =>
              setDepartment(value === 'none' ? '' : (value as CareDepartment))
            }
          >
            <SelectTrigger className="w-full [&>span]:truncate" aria-label="Department to act">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="none">Decide later</SelectItem>
              {departments.map((value) => (
                <SelectItem key={value} value={value}>
                  {departmentLabels[value]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </FormDialogField>
        <FormDialogField label="Subject" required>
          <Input
            value={subject}
            maxLength={180}
            onChange={(event) => setSubject(event.target.value)}
            placeholder="e.g. RC not received after 45 days"
          />
        </FormDialogField>
        <FormDialogField label="What the customer said" required className="sm:col-span-2">
          <Textarea
            value={description}
            maxLength={4000}
            onChange={(event) => setDescription(event.target.value)}
            placeholder="In their words, with any dates or names they gave"
          />
        </FormDialogField>
      </FormDialogSection>
    </FormDialog>
  );
}
