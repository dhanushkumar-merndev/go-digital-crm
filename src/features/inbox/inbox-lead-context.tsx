'use client';

import { useState } from 'react';
import Link from 'next/link';
import { Calendar, CalendarClock, Phone } from 'lucide-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  hasWorkspacePermission,
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { SearchSelect } from '@/components/ui/search-select';
import { Button } from '@/components/ui/button';
import { toast } from '@/components/ui/toast';
import { useDebouncedValue } from '@/hooks/use-debounced-value';
import { WorkCreateDialog } from '@/features/work/workspace-dialogs';
import { CustomerTelecmiCallDialog } from '@/features/customers/customer-360-actions';
import { useTrackRecentLead } from '@/features/leads/recent-leads';
import { fetchInboxLeadOptions, setInboxWorkingLead, type InboxConversation } from './inbox-api';
import { InboxReviewLinkButton } from './inbox-review-link';

/** Present only on a WhatsApp chat the user can send in. */
export type InboxReviewLinkOptions = {
  organizationId: string;
  personal: boolean;
  windowOpen: boolean | undefined;
  onSendText: (body: string) => void;
  onTemplateSent: () => void;
};

export function InboxLeadContext({
  conversation,
  leadId,
  onViewLeadChange,
  disabled,
  reviewLink,
}: {
  conversation: InboxConversation;
  leadId?: string;
  onViewLeadChange?: (leadId: string) => void;
  disabled: boolean;
  reviewLink?: InboxReviewLinkOptions;
}) {
  const session = useWorkspaceSession();
  const scope = workspaceQueryScope(session);
  const cache = useQueryClient();
  const [search, setSearch] = useState('');
  const [work, setWork] = useState<'followups' | 'appointments' | null>(null);
  const [callOpen, setCallOpen] = useState(false);
  const term = useDebouncedValue(search, 300);
  const options = useQuery({
    queryKey: ['inbox-lead-options', ...scope, conversation.id, conversation.lead_id, term],
    queryFn: ({ signal }) => fetchInboxLeadOptions(conversation.id, term, signal),
  });
  const selected = options.data?.find((lead) => lead.id === conversation.lead_id);
  useTrackRecentLead(options.data?.find((lead) => lead.id === leadId));
  const change = useMutation({
    meta: { toast: false },
    mutationFn: (id: string) =>
      setInboxWorkingLead({
        conversationId: conversation.id,
        leadId: id,
        expectedLeadId: conversation.lead_id,
      }),
    onSuccess: async () => {
      await Promise.all(
        [
          'shared-inbox',
          'shared-inbox-messages',
          'inbox-lead-options',
          'lead-detail',
          'customer-360',
        ].map((key) => cache.invalidateQueries({ queryKey: [key] })),
      );
      toast.add({
        type: 'success',
        title: 'Working lead updated',
        description: 'New messages will use this lead. Earlier messages keep their original lead.',
      });
    },
    onError: () => {
      void cache.invalidateQueries({ queryKey: ['shared-inbox', ...scope] });
      toast.add({
        type: 'error',
        title: 'Lead was not changed',
        description:
          'The context or your access may have changed. Check the current lead and try again.',
      });
    },
  });
  const canChange = !disabled && hasWorkspacePermission(session, 'message.send');
  const social =
    conversation.channel === 'FACEBOOK_MESSENGER' || conversation.channel === 'INSTAGRAM_MESSAGING';
  return (
    <div className="space-y-3">
      {onViewLeadChange && (
        <div className="space-y-1.5">
          <p className="text-[11px] font-semibold tracking-wider text-slate-400 uppercase">
            Enquiry context
          </p>
          <SearchSelect
            aria-label="View enquiry history"
            value={leadId ?? 'all'}
            options={[
              { value: 'all', label: 'All enquiries' },
              ...(options.data?.map((lead) => ({
                value: lead.id,
                // A Messenger or Instagram thread has no phone, so its picker lists the
                // branch's leads: name and phone tell them apart.
                label: social
                  ? `${lead.customer_name} · ${lead.interested_model ?? 'Enquiry'}`
                  : `${lead.interested_model ?? 'Enquiry'} · ${lead.id.slice(0, 8)}`,
                description: social
                  ? `${lead.phone} · ${lead.lifecycle_status}`
                  : `${lead.lifecycle_status} · ${new Date(lead.created_at).toLocaleDateString('en-IN')}`,
              })) ?? []),
            ]}
            search={search}
            onSearchChange={setSearch}
            onValueChange={onViewLeadChange}
            disabled={change.isPending}
            isPending={options.isPending}
            isFetching={options.isFetching}
            isError={options.isError}
            placeholder={leadId ? `Lead ${leadId.slice(0, 8)}` : 'Select an enquiry'}
            emptyMessage={
              social
                ? 'No lead in this branch matches. Search by name or phone.'
                : 'No accessible enquiries linked to this customer.'
            }
          />
          <p className="text-[11px] leading-snug text-slate-500">
            {conversation.lead_id ? (
              <span>
                Active enquiry:{' '}
                <strong className="font-medium text-slate-700">
                  {selected?.interested_model ?? 'Enquiry'} · {conversation.lead_id.slice(0, 8)}
                </strong>
                {!leadId ? ' (viewing all messages)' : ''}
              </span>
            ) : social ? (
              'Search a lead by name or phone, then click Work on this lead.'
            ) : (
              'Select an enquiry to assign new messages to it.'
            )}
          </p>
          {leadId && session && (
            <Button size="sm" variant="outline" className="h-8 w-full text-xs" asChild>
              <Link href={`/${session.roleKey}/leads/${leadId}`}>
                Open lead · calls & follow-ups
              </Link>
            </Button>
          )}
        </div>
      )}
      {!onViewLeadChange && (
        <p className="text-[11px] leading-snug text-slate-500">
          {conversation.lead_id
            ? `Active enquiry: ${selected?.interested_model ?? 'Enquiry'} · ${conversation.lead_id.slice(0, 8)}`
            : social
              ? 'Search a lead by name or phone, then select “Work on this lead”.'
              : 'Choose an enquiry and select “Work on this lead”.'}
        </p>
      )}
      {leadId && leadId !== conversation.lead_id && (
        <Button
          size="sm"
          variant="outline"
          className="h-8 w-full text-xs font-medium"
          disabled={!canChange || change.isPending}
          onClick={() => change.mutate(leadId)}
        >
          Work on this lead
        </Button>
      )}
      {selected && (!leadId || leadId === selected.id) && (
        <div className="flex flex-wrap gap-1.5">
          {hasWorkspacePermission(session, 'call.create') && (
            <Button
              size="sm"
              variant="outline"
              className="h-8 gap-1.5 px-2.5 text-xs font-medium"
              disabled={disabled || change.isPending}
              onClick={() => setCallOpen(true)}
            >
              <Phone className="size-3.5 shrink-0 text-slate-500" />
              Call through CRM
            </Button>
          )}
          {hasWorkspacePermission(session, 'followup.create') && (
            <Button
              size="sm"
              variant="outline"
              className="h-8 gap-1.5 px-2.5 text-xs font-medium"
              disabled={disabled || change.isPending}
              onClick={() => setWork('followups')}
            >
              <CalendarClock className="size-3.5 shrink-0 text-slate-500" />
              Follow-up
            </Button>
          )}
          {hasWorkspacePermission(session, 'appointment.create') && (
            <Button
              size="sm"
              variant="outline"
              className="h-8 gap-1.5 px-2.5 text-xs font-medium"
              disabled={disabled || change.isPending}
              onClick={() => setWork('appointments')}
            >
              <Calendar className="size-3.5 shrink-0 text-slate-500" />
              Appointment
            </Button>
          )}
          {reviewLink && (
            <InboxReviewLinkButton
              conversation={conversation}
              leadId={selected.id}
              organizationId={reviewLink.organizationId}
              personal={reviewLink.personal}
              windowOpen={reviewLink.windowOpen}
              disabled={disabled || change.isPending}
              onSendText={reviewLink.onSendText}
              onTemplateSent={reviewLink.onTemplateSent}
            />
          )}
        </div>
      )}
      {selected && session?.organizationId && (
        <CustomerTelecmiCallDialog
          key={selected.id}
          open={callOpen}
          onOpenChange={setCallOpen}
          customerId={selected.customer_id ?? ''}
          leadId={selected.id}
          organizationId={session.organizationId}
          customerName={selected.customer_name}
          customerPhone={selected.phone}
          onStarted={() => {
            void cache.invalidateQueries({ queryKey: ['lead-activity'] });
          }}
        />
      )}
      {selected && work && (
        <WorkCreateDialog
          key={`${selected.id}:${work}`}
          kind={work}
          open
          onOpenChange={(open) => {
            if (!open) setWork(null);
          }}
          lockInitialEntity
          initialEntity={{
            leadId: selected.id,
            customerId: selected.customer_id,
            branchId: selected.branch_id,
            teamId: selected.team_id,
            assignedUserId: selected.assigned_user_id,
            customerName: selected.customer_name,
            phone: selected.phone,
            interestedModel: selected.interested_model,
          }}
          onCreated={() => {
            void cache.invalidateQueries({ queryKey: ['lead-activity'] });
            void cache.invalidateQueries({ queryKey: ['lead-detail'] });
          }}
        />
      )}
    </div>
  );
}
