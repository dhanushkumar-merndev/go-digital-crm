'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CarFront, Sparkles } from 'lucide-react';
import { useState } from 'react';
import {
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { StatusBadge } from '@/components/shared/status-badge';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { Textarea } from '@/components/ui/textarea';
import { toast } from '@/components/ui/toast';
import { LeadBuyerCard } from '@/features/leads/lead-company-card';
import { fetchLeadDetail } from '@/features/leads/lead-detail-api';
import { LeadRequirementsCards } from '@/features/leads/lead-requirements-panel';
import {
  addCustomerNote,
  customerAiSummaryErrorMessage,
  customerAiSummaryKey,
  fetchCustomerAiSummary,
  generateCustomerAiSummary,
} from './customer-notes-ai-api';
import {
  fetchSalesCustomer360Section,
  type Customer360,
  type Customer360LeadOption,
} from './customer-workspace-api';

function shortDate(value: string) {
  return new Intl.DateTimeFormat('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  }).format(new Date(value));
}

function dateTime(value: string) {
  return new Intl.DateTimeFormat('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(new Date(value));
}

function enquiryLabel(option: Customer360LeadOption) {
  return [
    option.interested_model ?? 'Model not recorded',
    option.source,
    shortDate(option.created_at),
  ]
    .filter(Boolean)
    .join(' · ');
}

/**
 * The AI summary of the whole customer: every enquiry they can see, recent calls, notes,
 * bookings and owned vehicles. Saved for everyone who opens the customer; generating or
 * regenerating costs one AI credit, opening a saved one is free.
 */
export function CustomerAiSummaryCard({ customerId }: { customerId: string }) {
  const queryClient = useQueryClient();
  const session = useWorkspaceSession();
  const saved = useQuery({
    queryKey: customerAiSummaryKey(customerId),
    queryFn: ({ signal }) => fetchCustomerAiSummary(customerId, signal),
    staleTime: 60_000,
  });
  const generate = useMutation({
    meta: { toast: false },
    mutationFn: () => generateCustomerAiSummary({ customerId, requestId: crypto.randomUUID() }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: customerAiSummaryKey(customerId) });
      void queryClient.invalidateQueries({
        queryKey: ['header-credit-balance', ...workspaceQueryScope(session)],
      });
      toast.add({ type: 'success', title: 'AI summary ready · 1 AI credit used' });
    },
    onError: (error) =>
      toast.add({
        type: 'error',
        title: 'Summary not generated',
        description: customerAiSummaryErrorMessage(error),
      }),
  });
  const summary = saved.data;
  return (
    <Card className="border-violet-200 bg-violet-50/40 shadow-none">
      <CardHeader className="flex-row items-start justify-between gap-3 space-y-0">
        <div>
          <CardTitle className="flex items-center gap-2 text-base">
            <Sparkles className="size-4 text-violet-600" /> AI customer summary
          </CardTitle>
          <CardDescription>
            Every enquiry, recent calls, notes and vehicles in a few lines.
          </CardDescription>
        </div>
      </CardHeader>
      <CardContent className="grid gap-3">
        {saved.isPending ? (
          <Skeleton className="h-16 rounded-lg" />
        ) : summary ? (
          <>
            <p className="text-sm leading-6 text-slate-700">{summary.summary}</p>
            <p className="text-xs text-muted-foreground">
              Generated {dateTime(summary.generated_at)}
              {summary.generated_by_name ? ` by ${summary.generated_by_name}` : ''}
            </p>
          </>
        ) : (
          <p className="text-sm text-muted-foreground">
            No summary yet. Generate one to read this customer at a glance.
          </p>
        )}
        <Button
          size="sm"
          variant={summary ? 'outline' : 'default'}
          className="w-fit"
          disabled={generate.isPending || saved.isPending}
          onClick={() => generate.mutate()}
        >
          <Sparkles className="size-4" />
          {generate.isPending
            ? 'Writing…'
            : summary
              ? 'Regenerate · 1 credit'
              : 'Generate · 1 credit'}
        </Button>
      </CardContent>
    </Card>
  );
}

/** Notes on the customer, newest first, with a box to add one. */
export function CustomerNotesCard({
  customerId,
  notes,
  canAdd,
  onAdded,
}: {
  customerId: string;
  notes: Customer360['notes'];
  canAdd: boolean;
  onAdded?: () => void;
}) {
  const [body, setBody] = useState('');
  const add = useMutation({
    meta: { toast: false },
    mutationFn: () =>
      addCustomerNote({ customerId, body: body.trim(), requestId: crypto.randomUUID() }),
    onSuccess: () => {
      setBody('');
      onAdded?.();
      toast.add({ type: 'success', title: 'Note added' });
    },
    onError: () =>
      toast.add({
        type: 'error',
        title: 'Note not added',
        description: 'You may not have permission to add notes here. Try again.',
      }),
  });
  const trimmed = body.trim();
  return (
    <Card className="shadow-none">
      <CardHeader>
        <CardTitle className="text-base">Notes</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        {canAdd && (
          <div className="grid gap-2">
            <Textarea
              value={body}
              maxLength={2000}
              rows={3}
              placeholder="Add a note about this customer…"
              aria-label="New customer note"
              onChange={(event) => setBody(event.target.value)}
            />
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs text-muted-foreground">{body.length}/2000</span>
              <Button size="sm" disabled={!trimmed || add.isPending} onClick={() => add.mutate()}>
                {add.isPending ? 'Saving…' : 'Add note'}
              </Button>
            </div>
          </div>
        )}
        {notes.length ? (
          notes.slice(0, 8).map((note) => (
            <div key={note.id} className="rounded-lg border bg-muted/20 p-3">
              <p className="text-sm leading-6 whitespace-pre-wrap">{note.body}</p>
              <p className="mt-2 text-xs text-muted-foreground">
                {note.created_by_name ?? 'CRM user'} · {dateTime(note.created_at)}
              </p>
            </div>
          ))
        ) : (
          <p className="text-sm text-muted-foreground">No customer notes yet.</p>
        )}
      </CardContent>
    </Card>
  );
}

/**
 * What the customer owns and what they bought from us, across all of their enquiries.
 * The eager payload already carries both; the Sales Consultant hot path loads them here.
 */
export function CustomerVehiclesCard({
  data,
  eager,
  leadOptions,
}: {
  data: Customer360;
  eager: boolean;
  leadOptions: Customer360LeadOption[];
}) {
  const session = useWorkspaceSession();
  const customerId = data.customer.id;
  const canVehicles = data.section_access.vehicles;
  const canBookings = data.section_access.bookings;
  const vehicles = useQuery({
    queryKey: ['customer-360-overview-vehicles', ...workspaceQueryScope(session), customerId],
    queryFn: ({ signal }) =>
      fetchSalesCustomer360Section(
        { customerId, section: 'vehicles', page: 1, pageSize: 25 },
        signal,
      ),
    enabled: !eager && canVehicles,
    staleTime: 60_000,
  });
  const bookings = useQuery({
    queryKey: ['customer-360-overview-bookings', ...workspaceQueryScope(session), customerId],
    queryFn: ({ signal }) =>
      fetchSalesCustomer360Section(
        { customerId, section: 'bookings', page: 1, pageSize: 25 },
        signal,
      ),
    enabled: !eager && canBookings,
    staleTime: 60_000,
  });
  if (!canVehicles && !canBookings) return null;
  const owned = eager ? data.vehicles : (vehicles.data?.records ?? []);
  const bought = eager ? data.bookings : (bookings.data?.records ?? []);
  const loading = !eager && (vehicles.isPending || bookings.isPending);
  const modelOf = (leadId: string | null) =>
    leadOptions.find((option) => option.id === leadId)?.interested_model ?? null;
  return (
    <Card className="shadow-none">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <CarFront className="size-4 text-blue-600" /> Vehicles
        </CardTitle>
        <CardDescription>Owned and booked, across every enquiry.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {loading ? (
          <Skeleton className="h-20 rounded-lg" />
        ) : (
          <>
            {canBookings && (
              <div className="space-y-2">
                <p className="text-xs font-semibold text-slate-900">Booked with us</p>
                {bought.length ? (
                  bought.map((booking) => (
                    <div
                      key={booking.id}
                      className="flex items-center justify-between gap-3 rounded-lg border p-3"
                    >
                      <div>
                        <p className="text-sm font-semibold">
                          {modelOf(booking.lead_id) ?? 'Vehicle'} · {booking.booking_number}
                        </p>
                        <p className="text-xs text-muted-foreground">
                          Booked {shortDate(booking.created_at)}
                          {booking.expected_delivery_date
                            ? ` · delivery ${shortDate(booking.expected_delivery_date)}`
                            : ''}
                        </p>
                      </div>
                      <StatusBadge value={booking.status} />
                    </div>
                  ))
                ) : (
                  <p className="text-sm text-muted-foreground">No bookings yet.</p>
                )}
              </div>
            )}
            {canVehicles && (
              <div className="space-y-2">
                <p className="text-xs font-semibold text-slate-900">Owns now</p>
                {owned.length ? (
                  owned.map((vehicle) => (
                    <div key={vehicle.id} className="rounded-lg border p-3">
                      <p className="text-sm font-semibold">
                        {[vehicle.brand, vehicle.model, vehicle.variant]
                          .filter(Boolean)
                          .join(' ') || 'Vehicle'}
                      </p>
                      <p className="text-xs text-muted-foreground">
                        {[
                          vehicle.registration,
                          vehicle.purchase_year ?? vehicle.model_year,
                          vehicle.fuel_type,
                          vehicle.odometer_km == null
                            ? null
                            : `${vehicle.odometer_km.toLocaleString('en-IN')} km`,
                        ]
                          .filter(Boolean)
                          .join(' · ') || 'No details recorded'}
                      </p>
                    </div>
                  ))
                ) : (
                  <p className="text-sm text-muted-foreground">No owned vehicles recorded.</p>
                )}
              </div>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}

/**
 * The buyer, requirement, budget and exchange cards for one enquiry. A customer with more
 * than one enquiry gets a picker; the current opportunity is shown first and the others are
 * read from their own lead detail.
 */
export function EnquiryRequirements({
  data,
  leadOptions,
  canEdit,
  onSaved,
}: {
  data: Customer360;
  leadOptions: Customer360LeadOption[];
  canEdit: boolean;
  onSaved?: () => void;
}) {
  const session = useWorkspaceSession();
  const opportunity = data.current_opportunity;
  const [chosen, setChosen] = useState<string | null>(null);
  const selectedId = chosen ?? opportunity?.id ?? leadOptions[0]?.id ?? null;
  const isCurrent = Boolean(opportunity && selectedId === opportunity.id);
  const other = useQuery({
    queryKey: ['lead-detail', selectedId, ...workspaceQueryScope(session)],
    queryFn: ({ signal }) => fetchLeadDetail(selectedId!, signal),
    enabled: Boolean(selectedId) && !isCurrent,
    staleTime: 60_000,
  });
  if (!selectedId) return null;
  const picker =
    leadOptions.length > 1 ? (
      <Card className="shadow-none">
        <CardContent className="flex flex-wrap items-center justify-between gap-3 p-4">
          <div>
            <p className="text-sm font-semibold">Enquiry details</p>
            <p className="text-xs text-muted-foreground">
              {leadOptions.length} enquiries · pick one to see its requirement and budget.
            </p>
          </div>
          <Select value={selectedId} onValueChange={(value) => setChosen(value)}>
            <SelectTrigger className="w-full sm:w-80" aria-label="Enquiry">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {leadOptions.map((option) => (
                <SelectItem key={option.id} value={option.id}>
                  {enquiryLabel(option)}
                  {option.id === opportunity?.id ? ' (current)' : ''}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </CardContent>
      </Card>
    ) : null;
  const saved = () => {
    void other.refetch();
    onSaved?.();
  };
  if (isCurrent && opportunity) {
    return (
      <>
        {picker}
        <LeadBuyerCard
          leadId={opportunity.id}
          buyerType={opportunity.buyer_type}
          company={opportunity.company}
          canEdit={canEdit}
          onSaved={saved}
        />
        <LeadRequirementsCards
          leadId={opportunity.id}
          customerId={data.customer.id}
          interestedModel={opportunity.interested_model}
          requirements={opportunity.requirements}
          exchangeVehicle={opportunity.exchange_vehicle}
          exchangeCase={opportunity.exchange_case}
          canEdit={canEdit}
          onSaved={saved}
        />
      </>
    );
  }
  if (other.isPending) {
    return (
      <>
        {picker}
        <Skeleton className="h-48 rounded-xl" />
      </>
    );
  }
  if (other.isError || !other.data) {
    return (
      <>
        {picker}
        <Card className="shadow-none">
          <CardContent className="flex items-center justify-between gap-3 p-4 text-sm">
            <span className="text-muted-foreground">This enquiry could not be loaded.</span>
            <Button size="sm" variant="outline" onClick={() => void other.refetch()}>
              Try again
            </Button>
          </CardContent>
        </Card>
      </>
    );
  }
  const lead = other.data;
  return (
    <>
      {picker}
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <Badge variant="secondary">Earlier enquiry</Badge>
        <StatusBadge value={lead.lead.lifecycle_status} />
      </div>
      <LeadBuyerCard
        leadId={lead.lead.id}
        buyerType={lead.buyer_type}
        company={lead.company}
        canEdit={canEdit && lead.access.can_update && !lead.access.read_only}
        onSaved={saved}
      />
      <LeadRequirementsCards
        leadId={lead.lead.id}
        customerId={data.customer.id}
        interestedModel={lead.lead.interested_model}
        requirements={lead.requirements}
        exchangeVehicle={lead.exchange_vehicle}
        exchangeCase={lead.exchange_case}
        canEdit={canEdit && lead.access.can_update && !lead.access.read_only}
        onSaved={saved}
      />
    </>
  );
}
