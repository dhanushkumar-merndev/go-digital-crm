'use client';

import {
  keepPreviousData,
  onlineManager,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import {
  ArrowUpRight,
  Check,
  CheckCheck,
  ChevronLeft,
  CircleAlert,
  Clock3,
  FileText,
  MessageCircleMore,
  RefreshCw,
  Search,
  Send,
  UserRound,
  WifiOff,
  X,
  Zap,
} from 'lucide-react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { PersonalWhatsAppDialog } from './personal-whatsapp-dialog';
import { PersonalWhatsAppTemplatePicker } from './personal-whatsapp-template-picker';
import { InboxLeadContext, type InboxReviewLinkOptions } from './inbox-lead-context';
import { InboxMessageScroller } from './inbox-message-scroller';
import { fetchInboxMatchableLead, fetchPersonalContactRecords } from './inbox-api';
import { resolveLeadCustomer } from '@/features/customers/customer-workspace-api';
import { CustomerMatchDialog } from '@/features/customers/customer-match-dialog';
import { voiceCallingEnabled } from '@/features/calling/voice-flag';
import {
  formatWindowExpiry,
  WhatsAppBusinessTemplatePanel,
  WhatsAppTemplateSendDialog,
} from './whatsapp-business-templates';
import {
  acknowledgeUnknownWhatsAppMessage,
  fetchPersonalWhatsAppStatus,
  personalWhatsAppReason,
  syncPersonalWhatsApp,
} from './personal-whatsapp-api';
import { InboxSkeleton } from '@/components/skeletons/sales-consultant-skeletons';
import {
  hasWorkspacePermission,
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { useSalesConsultantCache } from '@/features/sales-consultant/sales-consultant-cache';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';
import { toast } from '@/components/ui/toast';
import { useDebouncedValue } from '@/hooks/use-debounced-value';
import { useTenantRealtimeInvalidation } from '@/lib/realtime/use-realtime-invalidation';
import {
  fetchInboxConversationPage,
  fetchInboxMessagePage,
  fetchWhatsAppReplyTemplates,
  sendInboxWhatsAppMessage,
  type InboxConversation,
} from './inbox-api';
import {
  leadWhatsAppErrorMessage,
  openLeadWhatsAppConversation,
  type LeadWhatsAppChannel,
} from '@/features/leads/lead-whatsapp-api';
import { fetchLeadWorkspaceRecords } from '@/features/leads/lead-workspace-api';
import { retryRpcRead } from '@/lib/supabase/read-rpc';
import { useFillViewportHeight } from '@/lib/layout/use-fill-viewport-height';
import { defaultLeadQuery, isUuid } from '@/features/leads/lead-workspace-query';
import { PageRefreshButton } from '@/components/shared/page-refresh-button';

// WhatsApp-style ticks, kept to three states: Sending, Sent, Seen. An
// unconfirmed (UNKNOWN) send is still waiting for WhatsApp's receipt, which
// upgrades it by itself, so it reads as Sending rather than as an error.
function MessageStatus({ status }: { status: string | null }) {
  if (!status) return null;
  const view =
    status === 'READ'
      ? { icon: <CheckCheck className="size-3 text-sky-600" />, label: 'Seen', tone: '' }
      : status === 'DELIVERED'
        ? { icon: <CheckCheck className="size-3" />, label: 'Delivered', tone: '' }
        : status === 'SENT'
          ? { icon: <Check className="size-3" />, label: 'Sent', tone: '' }
          : status === 'FAILED'
            ? { icon: <CircleAlert className="size-3" />, label: 'Not sent', tone: 'text-red-600' }
            : status === 'UNCONFIRMED'
              ? { icon: <Clock3 className="size-3" />, label: 'Not confirmed', tone: '' }
              : { icon: <Clock3 className="size-3" />, label: 'Sending', tone: '' };
  return (
    <span className={`inline-flex items-center gap-0.5 ${view.tone}`}>
      {view.icon}
      {view.label}
    </span>
  );
}

// A reply typed in the composer. It shows immediately and is dispatched in
// order, one at a time, because personal WhatsApp allows a single send in
// flight and a short gap between sends. `id` is the idempotency key.
type OutboxItem = {
  id: string;
  organizationId: string;
  conversationId: string;
  expectedLeadId: string | null;
  context: string;
  body: string;
  personal: boolean;
  state: 'queued' | 'sent' | 'failed';
  attempts: number;
  createdAt: number;
  retryAt?: number;
  messageId?: string;
  status?: string;
};
// Server says "not yet" (previous send still settling): wait for WhatsApp's
// receipt and try the same message again instead of failing it.
/** The channel filter's values; a link may preselect only one of these. */
const inboxChannels = [
  'all',
  'WHATSAPP_BUSINESS',
  'WHATSAPP_PERSONAL',
  'INSTAGRAM_MESSAGING',
  'FACEBOOK_MESSENGER',
];

const TRANSIENT_SEND_ERRORS = [
  'PERSONAL_WHATSAPP_SEND_UNRESOLVED',
  'PERSONAL_WHATSAPP_RATE_LIMITED',
];
// The gateway rejected before dispatch (the server marks that attempt FAILED),
// so nothing reached WhatsApp: queue it again under a new key once reconnected.
const REJECTED_BEFORE_SEND = ['PERSONAL_WHATSAPP_DISCONNECTED', 'PERSONAL_WHATSAPP_LEASE_LOST'];
function sendFailureReason(code: string) {
  return code === 'LEAD_CONTEXT_CHANGED'
    ? 'The working lead changed. Check the selected lead before sending again.'
    : code.startsWith('PERSONAL_WHATSAPP_')
      ? (personalWhatsAppReason(code) ?? 'Reply unavailable.')
      : code === 'WHATSAPP_TEMPLATE_REQUIRED'
        ? 'The WhatsApp service window has closed. Use an approved template.'
        : code === 'WHATSAPP_CREDENTIAL_UNREADABLE' || code === 'WHATSAPP_NOT_CONFIGURED'
          ? leadWhatsAppErrorMessage(new Error(code))
          : 'Check the connected channel and try again.';
}

function formatTime(value: string | null) {
  if (!value) return '';
  const date = new Date(value);
  const today = new Date();
  return date.toDateString() === today.toDateString()
    ? new Intl.DateTimeFormat('en-IN', { hour: '2-digit', minute: '2-digit' }).format(date)
    : new Intl.DateTimeFormat('en-IN', { day: '2-digit', month: 'short' }).format(date);
}

function formatDayLabel(value: string) {
  const date = new Date(value);
  const today = new Date();
  if (date.toDateString() === today.toDateString()) return 'Today';
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  if (date.toDateString() === yesterday.toDateString()) return 'Yesterday';
  return new Intl.DateTimeFormat('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  }).format(date);
}

function initialsFor(name: string) {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return '?';
  return parts
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? '')
    .join('');
}

function channelLabel(channel: string) {
  if (channel === 'WHATSAPP_BUSINESS') return 'Official WhatsApp';
  if (channel === 'WHATSAPP_PERSONAL') return 'My WhatsApp';
  if (channel === 'INSTAGRAM_MESSAGING') return 'Instagram';
  if (channel === 'FACEBOOK_MESSENGER') return 'Messenger';
  if (channel === 'SMS') return 'SMS';
  if (channel === 'EMAIL') return 'Email';
  return channel.replaceAll('_', ' ');
}

function channelTone(channel: string) {
  if (channel === 'WHATSAPP_PERSONAL') return 'bg-teal-50 text-teal-700 ring-1 ring-teal-200/70';
  if (channel === 'WHATSAPP_BUSINESS')
    return 'bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200/70';
  if (channel === 'INSTAGRAM_MESSAGING')
    return 'bg-fuchsia-50 text-fuchsia-700 ring-1 ring-fuchsia-200/70';
  if (channel === 'FACEBOOK_MESSENGER') return 'bg-blue-50 text-blue-700 ring-1 ring-blue-200/70';
  if (channel === 'EMAIL') return 'bg-slate-100 text-slate-700 ring-1 ring-slate-200/80';
  return 'bg-orange-50 text-orange-700 ring-1 ring-orange-200/70';
}

function ConversationListItem({
  conversation,
  active,
  onClick,
}: {
  conversation: InboxConversation;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      className={`flex w-full items-start gap-2.5 border-b border-slate-100 px-3.5 py-3 text-left transition-colors ${
        active
          ? 'border-l-[3px] border-l-primary bg-primary/[0.04]'
          : 'border-l-[3px] border-l-transparent hover:bg-slate-50/80'
      }`}
      onClick={onClick}
    >
      <span
        aria-hidden
        className={`mt-0.5 grid size-8 shrink-0 place-items-center rounded-full text-xs font-semibold ${
          active ? 'bg-primary text-primary-foreground' : 'bg-slate-100 text-slate-600'
        }`}
      >
        {initialsFor(conversation.customer_name)}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline justify-between gap-2">
          <p className="truncate text-sm font-semibold text-slate-900">
            {conversation.customer_name}
          </p>
          <time className="shrink-0 text-[11px] text-slate-400">
            {formatTime(conversation.last_message_at)}
          </time>
        </div>
        <div className="mt-0.5 flex items-center gap-1.5">
          <span
            className={`shrink-0 whitespace-nowrap rounded px-1.5 py-0.5 text-[10px] font-medium leading-none ${channelTone(conversation.channel)}`}
          >
            {channelLabel(conversation.channel)}
          </span>
          <span className="truncate text-[11px] text-slate-500">
            {conversation.interested_model ?? conversation.phone ?? 'Conversation'}
          </span>
        </div>
        <p className="mt-1.5 truncate text-xs text-slate-500">
          {conversation.last_message_body ??
            (conversation.last_message_at ? 'Attachment or template message' : 'No messages yet')}
        </p>
      </div>
    </button>
  );
}

function InboxEmpty({ label }: { label: string }) {
  return (
    <div className="flex h-full min-h-36 flex-col items-center justify-center p-8 text-center">
      <MessageCircleMore className="size-8 text-blue-600" />
      <p className="mt-3 font-semibold">{label}</p>
      <p className="mt-1 max-w-sm text-sm text-muted-foreground">
        Provider conversations will appear here automatically when they are connected and within
        your access scope.
      </p>
    </div>
  );
}

export function InboxWorkspace({
  role,
  leadId,
  customerId,
  embedded = false,
  readOnly = false,
  initialChannel = 'all',
  initialConversationId = null,
}: {
  role: string;
  leadId?: string;
  customerId?: string;
  embedded?: boolean;
  readOnly?: boolean;
  initialChannel?: string;
  initialConversationId?: string | null;
}) {
  const session = useWorkspaceSession();
  const salesConsultantCache = useSalesConsultantCache();
  const queryScope = workspaceQueryScope(session);
  // A lead's My WhatsApp / Official WhatsApp action links here with the thread to open:
  // ?channel=…&conversation=…&lead=… (ids only, never a name or phone).
  const searchParams = useSearchParams();
  const linkParam = (name: string) => (embedded ? null : searchParams.get(name));
  const linkedChannel = inboxChannels.includes(linkParam('channel') ?? '')
    ? linkParam('channel')
    : null;
  const linkedConversationId = isUuid(linkParam('conversation') ?? '')
    ? linkParam('conversation')
    : null;
  const linkedLeadId = isUuid(linkParam('lead') ?? '') ? linkParam('lead') : null;
  const [search, setSearch] = useState('');
  const [channel, setChannel] = useState(linkedChannel ?? initialChannel);
  const [selectedId, setSelectedId] = useState<string | null>(
    linkedConversationId ?? initialConversationId,
  );
  const [draft, setDraft] = useState('');
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const hasVoiceDesk =
    !embedded && voiceCallingEnabled && (role === 'telecaller' || role === 'sales-consultant');
  const fillViewport = useFillViewportHeight(16);
  const [draftConversation, setDraftConversation] = useState<string | null>(null);
  const [quickTrayContext, setQuickTrayContext] = useState<string | null>(null);
  const [detailTab, setDetailTab] = useState<'details' | 'replies'>('details');
  const [outbox, setOutbox] = useState<OutboxItem[]>([]);
  const dispatching = useRef<string | null>(null);
  const lastSendDone = useRef(0);
  // Set when the last result left the server with an unresolved send, so the
  // next dispatch waits for a status read taken after it.
  const awaitStatus = useRef(false);
  const online = useSyncExternalStore(
    (notify) => onlineManager.subscribe(notify),
    () => onlineManager.isOnline(),
    () => true,
  );
  const [dispatchWake, setDispatchWake] = useState(0);
  // The last send this thread could not deliver, shown above the composer
  // (not as a toast) so the fix sits next to it.
  const [sendNotice, setSendNotice] = useState<{ conversationId: string; code: string } | null>(
    null,
  );
  const [linkingCustomer, setLinkingCustomer] = useState(false);
  const queryClient = useQueryClient();
  const debouncedSearch = useDebouncedValue(search, 300);
  const conversations = useInfiniteQuery({
    queryKey: ['shared-inbox', ...queryScope, leadId, customerId, debouncedSearch, channel],
    initialPageParam: 1,
    queryFn: ({ signal, pageParam }) =>
      fetchInboxConversationPage(
        { search: debouncedSearch, channel, page: pageParam, leadId, customerId },
        signal,
      ),
    getNextPageParam: (lastPage, _pages, lastPageParam) =>
      lastPage.records.length && lastPageParam * 25 < lastPage.total
        ? lastPageParam + 1
        : undefined,
    staleTime: 60_000,
    // Each search or channel change is a new key. Keeping the previous result
    // keeps the page mounted instead of dropping back to the full skeleton on
    // every keystroke; the stale rows themselves are hidden below.
    placeholderData: keepPreviousData,
    // Realtime is primary; recover missed events while viewing the first page.
    refetchInterval: (query) => (query.state.data?.pages.length === 1 ? 15_000 : false),
    retry: 1,
  });
  const searchingConversations = conversations.isPlaceholderData;
  const listedRows = useMemo(
    () =>
      searchingConversations
        ? []
        : [
            ...new Map(
              (conversations.data?.pages.flatMap((page) => page.records) ?? []).map((row) => [
                row.id,
                row,
              ]),
            ).values(),
          ],
    [conversations.data?.pages, searchingConversations],
  );
  // The list is ordered by latest message, so a thread just opened from a lead (often
  // with no messages yet) can sit beyond the first page. Read that lead's threads and
  // put the linked one on top until it appears in the list itself.
  const linkedMissing =
    Boolean(linkedConversationId && linkedLeadId) &&
    conversations.isSuccess &&
    !searchingConversations &&
    !listedRows.some((row) => row.id === linkedConversationId);
  const linkedConversation = useQuery({
    queryKey: ['shared-inbox', ...queryScope, 'linked', linkedLeadId, linkedConversationId],
    queryFn: ({ signal }) =>
      fetchInboxConversationPage(
        { search: '', channel: 'all', page: 1, leadId: linkedLeadId ?? undefined },
        signal,
      ),
    enabled: linkedMissing,
    staleTime: 60_000,
    retry: 1,
  });
  const linkedRow = linkedMissing
    ? linkedConversation.data?.records.find((row) => row.id === linkedConversationId)
    : undefined;
  const conversationRows = useMemo(
    () =>
      linkedRow && !debouncedSearch.trim() && (channel === 'all' || channel === linkedRow.channel)
        ? [linkedRow, ...listedRows]
        : listedRows,
    [linkedRow, listedRows, debouncedSearch, channel],
  );
  const activeConversation = useMemo(() => {
    const rows = conversationRows;
    return rows.find((item) => item.id === selectedId) ?? rows[0] ?? null;
  }, [conversationRows, selectedId]);
  // The list only holds conversations that already exist, so a lead nobody has
  // messaged yet could never be found here. Searching also offers the user's own
  // leads (same scope as My Leads) with a Chat button that opens the thread.
  const startChannels: LeadWhatsAppChannel[] =
    channel === 'WHATSAPP_BUSINESS' || channel === 'WHATSAPP_PERSONAL'
      ? [channel]
      : channel === 'all'
        ? ['WHATSAPP_BUSINESS', 'WHATSAPP_PERSONAL']
        : [];
  const canStartChat =
    !leadId &&
    !customerId &&
    !readOnly &&
    startChannels.length > 0 &&
    hasWorkspacePermission(session, 'message.send');
  const leadSearch = debouncedSearch.trim();
  const leadMatches = useQuery({
    queryKey: ['inbox-lead-matches', ...queryScope, leadSearch],
    queryFn: ({ signal }) =>
      fetchLeadWorkspaceRecords({ ...defaultLeadQuery, search: leadSearch }, signal),
    enabled: canStartChat && leadSearch.length >= 2,
    staleTime: 60_000,
    retry: retryRpcRead,
  });
  const openedThreads = useMemo(
    () => new Set(conversationRows.map((row) => `${row.lead_id}:${row.channel}`)),
    [conversationRows],
  );
  const startableLeads = (leadMatches.data?.records ?? [])
    .map((lead) => ({
      lead,
      channels: startChannels.filter((option) => !openedThreads.has(`${lead.id}:${option}`)),
    }))
    .filter((match) => match.channels.length > 0);
  const startChat = useMutation({
    meta: { toast: false },
    mutationFn: (input: { leadId: string; channel: LeadWhatsAppChannel }) =>
      openLeadWhatsAppConversation(input),
    onSuccess: async (conversation) => {
      await queryClient.invalidateQueries({ queryKey: ['shared-inbox', ...queryScope] });
      setSelectedId(conversation.conversation_id);
    },
    onError: (error) =>
      toast.add({
        type: 'error',
        priority: 'high',
        title: 'WhatsApp is unavailable',
        description: leadWhatsAppErrorMessage(error),
      }),
  });
  const [historySelection, setHistorySelection] = useState<{
    conversationId: string;
    leadId: string | null;
  } | null>(null);
  const historyLeadId =
    leadId ??
    (historySelection?.conversationId === activeConversation?.id
      ? historySelection?.leadId
      : undefined) ??
    undefined;
  const viewLeadHistory =
    !leadId && activeConversation
      ? (id: string) => {
          setHistorySelection({
            conversationId: activeConversation.id,
            leadId: id === 'all' ? null : id,
          });
        }
      : undefined;
  const messages = useInfiniteQuery({
    queryKey: ['shared-inbox-messages', ...queryScope, activeConversation?.id, historyLeadId],
    initialPageParam: { beforeAt: null as string | null, beforeId: null as string | null },
    queryFn: ({ signal, pageParam }) =>
      fetchInboxMessagePage(
        { conversationId: activeConversation!.id, leadId: historyLeadId, ...pageParam },
        signal,
      ),
    getNextPageParam: (lastPage) =>
      lastPage.has_more
        ? { beforeAt: lastPage.next_before_at, beforeId: lastPage.next_before_id }
        : undefined,
    enabled: Boolean(activeConversation),
    staleTime: 30_000,
    // Keep receiving updates after the reader has loaded earlier timeline pages.
    // This reads CRM messages only; it never requests WhatsApp history.
    refetchInterval: 5000,
    retry: 1,
  });
  const personalConversation = activeConversation?.channel === 'WHATSAPP_PERSONAL';
  const businessConversation = activeConversation?.channel === 'WHATSAPP_BUSINESS';
  // Messenger and Instagram: plain text inside the 24 hours after the customer's
  // last message; Meta refuses a standard reply after that.
  const socialConversation =
    activeConversation?.channel === 'FACEBOOK_MESSENGER' ||
    activeConversation?.channel === 'INSTAGRAM_MESSAGING';
  const socialWindowExpiresAt = socialConversation
    ? (activeConversation?.reply_window_expires_at ?? null)
    : null;
  const socialWindowOpen =
    socialWindowExpiresAt !== null && new Date(socialWindowExpiresAt).getTime() > Date.now();
  const canSendBusiness =
    businessConversation &&
    !readOnly &&
    activeConversation.status === 'OPEN' &&
    hasWorkspacePermission(session, 'message.send');
  // Official WhatsApp takes free text only inside the 24-hour window that opens
  // when the customer writes in; outside it the first message is a template.
  const replyTemplates = useQuery({
    queryKey: ['whatsapp-reply-templates', ...queryScope, activeConversation?.id],
    queryFn: ({ signal }) => fetchWhatsAppReplyTemplates(activeConversation!.id, signal),
    enabled: canSendBusiness,
    staleTime: 30_000,
    // The window opens the moment the customer replies; pick that up promptly.
    refetchInterval: 30_000,
    retry: 1,
    meta: { persist: false },
  });
  const [templateDialog, setTemplateDialog] = useState<{ templateId: string | null } | null>(null);
  // Closed until the server says otherwise. If the check itself fails, the
  // composer stays usable and the server still refuses text outside the window.
  const businessWindowClosed =
    canSendBusiness && replyTemplates.isSuccess && !replyTemplates.data.window_open;
  const personalStatus = useQuery({
    queryKey: ['personal-whatsapp-status', ...queryScope, activeConversation?.id],
    queryFn: ({ signal }) => fetchPersonalWhatsAppStatus(activeConversation?.id, signal),
    enabled: personalConversation,
    refetchInterval: (query) => {
      const status = query.state.data;
      return !status || status.send_disabled_reason ? 2000 : 15_000;
    },
    retry: 1,
    staleTime: 0,
    gcTime: 0,
    meta: { persist: false },
  });
  const messageRows =
    messages.data?.pages
      .slice()
      .reverse()
      .flatMap((item) => item.records) ?? [];
  const draftContext = `${activeConversation?.id}:${activeConversation?.lead_id}:${historyLeadId}`;
  const visibleDraft = draftConversation === draftContext ? draft : '';
  const quickTrayOpen = quickTrayContext === draftContext;
  useTenantRealtimeInvalidation(session?.organizationId, [
    {
      resource: 'communications',
      queryKeys: [
        ['shared-inbox', ...queryScope],
        ['shared-inbox-messages', ...queryScope],
        ['personal-whatsapp-status', ...queryScope],
        ['whatsapp-reply-templates', ...queryScope],
      ],
      tableQueryKeys: { templates: [['personal-whatsapp-templates', ...queryScope]] },
    },
  ]);
  const syncHistory = useMutation({
    meta: { toast: false },
    mutationFn: (conversation: { id: string; customerName: string }) =>
      syncPersonalWhatsApp(conversation.id),
    onError: (error) =>
      toast.add({
        type: 'error',
        title: 'Sync could not start',
        description:
          personalWhatsAppReason(error instanceof Error ? error.message : null) ??
          'Reconnect My WhatsApp and try again.',
      }),
  });
  const canSend =
    !readOnly &&
    (!historyLeadId || activeConversation?.lead_id === historyLeadId) &&
    Boolean(session?.organizationId) &&
    hasWorkspacePermission(session, 'message.send') &&
    (activeConversation?.channel === 'WHATSAPP_BUSINESS' ||
      (socialConversation && socialWindowOpen) ||
      (personalConversation &&
        personalStatus.isSuccess &&
        personalStatus.data &&
        !personalStatus.data.send_disabled_reason)) &&
    activeConversation.status === 'OPEN';
  // Personal replies may still be typed while the previous one settles or the
  // short send gap runs; they wait in the outbox. Other reasons block the composer.
  const personalReason = personalStatus.data?.send_disabled_reason ?? null;
  // My WhatsApp sends only when the number resolves to one customer or lead; a
  // lead not yet linked to the customer who owns the number is refused. Offer
  // the link here so the chat can be unblocked without leaving the Inbox.
  const workingLeadId = personalConversation ? (activeConversation?.lead_id ?? null) : null;
  const matchableLead = useQuery({
    queryKey: ['inbox-matchable-lead', ...queryScope, workingLeadId],
    queryFn: ({ signal }) => fetchInboxMatchableLead(workingLeadId!, signal),
    enabled: Boolean(workingLeadId),
    staleTime: 30_000,
  });
  const threadNotice =
    sendNotice && activeConversation && sendNotice.conversationId === activeConversation.id
      ? sendNotice.code
      : null;
  const sendDenied = threadNotice === 'PERSONAL_WHATSAPP_SEND_DENIED';
  const leadUnlinked = Boolean(matchableLead.data && !matchableLead.data.customer_id);
  const canLinkCustomer =
    hasWorkspacePermission(session, 'customer.link') ||
    hasWorkspacePermission(session, 'customer.create');
  // Refused as ambiguous although the working lead has a customer: older leads on
  // the same number were never linked to that customer. List them with a one-click
  // link; each link goes through resolve_lead_customer and its own checks and audit.
  const contactRecords = useQuery({
    queryKey: ['inbox-contact-records', ...queryScope, activeConversation?.id],
    queryFn: () => fetchPersonalContactRecords(activeConversation!.id),
    enabled: Boolean(personalConversation && sendDenied && !leadUnlinked && activeConversation),
    staleTime: 0,
  });
  const linkableLeads =
    contactRecords.data?.customer_id && hasWorkspacePermission(session, 'customer.link')
      ? contactRecords.data.unlinked_leads
      : [];
  const [linkOutcome, setLinkOutcome] = useState<{ linked: number; failed: number } | null>(null);
  const linkLeads = useMutation({
    meta: { toast: false },
    mutationFn: async (input: {
      conversationId: string;
      customerId: string;
      customerName: string;
      leads: { id: string; updated_at: string }[];
    }) => {
      let linked = 0;
      let failed = 0;
      for (const lead of input.leads) {
        try {
          await resolveLeadCustomer({
            leadId: lead.id,
            expectedLeadUpdatedAt: lead.updated_at,
            resolution: 'LINK_EXISTING',
            customerId: input.customerId,
            reason: `Same WhatsApp number as ${input.customerName}; linked from the WhatsApp chat`,
            requestId: crypto.randomUUID(),
          });
          linked += 1;
        } catch {
          failed += 1;
        }
      }
      return { ...input, linked, failed };
    },
    onSuccess: (result) => {
      setLinkOutcome({ linked: result.linked, failed: result.failed });
      void queryClient.invalidateQueries({
        queryKey: ['inbox-contact-records', ...queryScope],
      });
      void queryClient.invalidateQueries({
        queryKey: ['personal-whatsapp-status', ...queryScope],
      });
      salesConsultantCache.invalidate('inbox.message.sent');
      if (result.failed === 0) retryFailedInThread(result.conversationId);
    },
  });
  const pausedUntil =
    personalConversation && personalReason === 'PERSONAL_WHATSAPP_PAUSED'
      ? (personalStatus.data?.paused_until ?? null)
      : null;
  const canCompose =
    canSend ||
    (!readOnly &&
      (!historyLeadId || activeConversation?.lead_id === historyLeadId) &&
      Boolean(session?.organizationId) &&
      hasWorkspacePermission(session, 'message.send') &&
      personalConversation &&
      Boolean(personalStatus.data) &&
      (personalReason === 'PERSONAL_WHATSAPP_SEND_UNRESOLVED' ||
        personalReason === 'PERSONAL_WHATSAPP_DISCONNECTED' ||
        // Paused: replies wait in the outbox and go once the pause ends.
        personalReason === 'PERSONAL_WHATSAPP_PAUSED') &&
      activeConversation.status === 'OPEN');
  const send = useMutation({
    // The outbox retries a send several times and toasts only the final
    // failure; the generic toast would fire on every attempt.
    meta: { toast: false },
    mutationFn: (item: OutboxItem) =>
      sendInboxWhatsAppMessage({
        organizationId: item.organizationId,
        conversationId: item.conversationId,
        expectedLeadId: item.expectedLeadId,
        body: item.body,
        applicationMessageId: item.id,
      }),
  });
  const sendMutate = send.mutateAsync;
  const outboxBusy = outbox.some((item) => item.state === 'queued');
  useEffect(() => {
    if (dispatching.current || !online) return;
    const next = outbox.find((item) => item.state === 'queued');
    if (!next) return;
    if (next.personal) {
      const reason = personalStatus.data?.send_disabled_reason;
      if (!personalStatus.data) return;
      // A confirmed send frees the slot at once; only an unresolved one needs
      // a fresh status read first. Other reasons are waited out, never failed.
      if (awaitStatus.current && (reason || personalStatus.dataUpdatedAt <= lastSendDone.current))
        return;
      if (reason && reason !== 'PERSONAL_WHATSAPP_SEND_UNRESOLVED') return;
    }
    const wait = (next.retryAt ?? 0) - Date.now();
    if (wait > 0) {
      const timer = setTimeout(() => setDispatchWake((value) => value + 1), wait);
      return () => clearTimeout(timer);
    }
    dispatching.current = next.id;
    const settle = (patch: Partial<OutboxItem>, unresolved: boolean) => {
      dispatching.current = null;
      awaitStatus.current = unresolved;
      lastSendDone.current = Date.now();
      setOutbox((items) =>
        items.map((item) => (item.id === next.id ? { ...item, ...patch } : item)),
      );
      void queryClient.invalidateQueries({
        queryKey: ['personal-whatsapp-status', ...queryScope],
      });
    };
    sendMutate(next)
      .then((result) => {
        salesConsultantCache.invalidate('inbox.message.sent');
        settle(
          { state: 'sent', messageId: result?.message_id, status: result?.status },
          next.personal && !['SENT', 'DELIVERED', 'READ', 'FAILED'].includes(result?.status ?? ''),
        );
      })
      .catch((error: unknown) => {
        const code = error instanceof Error ? error.message : '';
        // Lost network: keep it queued and resend with the same idempotency
        // key, so a request that did reach the server is never sent twice.
        if (code === 'NETWORK_UNAVAILABLE') {
          settle({ retryAt: Date.now() + 2000 }, false);
          return;
        }
        // The pause started after the last status read: keep the reply queued
        // (same id, nothing was stored) until the status shows it has ended.
        if (code === 'PERSONAL_WHATSAPP_PAUSED') {
          settle({ retryAt: Date.now() + 5000 }, true);
          return;
        }
        if (REJECTED_BEFORE_SEND.includes(code) && next.attempts < 6) {
          settle(
            { id: crypto.randomUUID(), attempts: next.attempts + 1, retryAt: Date.now() + 2000 },
            true,
          );
          return;
        }
        if (TRANSIENT_SEND_ERRORS.includes(code) && next.attempts < 6) {
          settle({ attempts: next.attempts + 1, retryAt: Date.now() + 1000 }, true);
          return;
        }
        settle({ state: 'failed' }, false);
        setSendNotice({ conversationId: next.conversationId, code });
      });
  }, [
    outbox,
    online,
    personalStatus.data,
    personalStatus.dataUpdatedAt,
    dispatchWake,
    sendMutate,
    queryClient,
    queryScope,
    salesConsultantCache,
  ]);
  function sendReply() {
    const body = visibleDraft.trim();
    if (!enqueueReply(body)) return;
    setDraft('');
    composerRef.current?.focus();
  }
  // A typed reply and the sidebar's review link share one outbox, so personal
  // WhatsApp pacing, retries and idempotency apply to both.
  function enqueueReply(body: string) {
    if (!session?.organizationId || !activeConversation || !canCompose || !body) return false;
    setOutbox((items) => [
      ...items,
      {
        id: crypto.randomUUID(),
        organizationId: session.organizationId!,
        conversationId: activeConversation.id,
        expectedLeadId: activeConversation.lead_id,
        context: draftContext,
        body,
        personal: Boolean(personalConversation),
        state: 'queued',
        attempts: 0,
        createdAt: Date.now(),
      },
    ]);
    return true;
  }
  const reviewLink: InboxReviewLinkOptions | undefined =
    session?.organizationId && activeConversation && (personalConversation || canSendBusiness)
      ? {
          organizationId: session.organizationId,
          personal: Boolean(personalConversation),
          windowOpen: replyTemplates.data?.window_open,
          onSendText: (body) => {
            if (!enqueueReply(body))
              toast.add({
                type: 'error',
                title: 'Review link not sent',
                description: 'This chat cannot send right now. Check My WhatsApp is connected.',
              });
          },
          onTemplateSent: () => {
            salesConsultantCache.invalidate('inbox.message.sent');
            void queryClient.invalidateQueries({
              queryKey: ['shared-inbox-messages', ...queryScope],
            });
          },
        }
      : undefined;
  function retryFailedInThread(conversationId: string) {
    setSendNotice(null);
    setOutbox((items) =>
      items.map((item) =>
        item.conversationId === conversationId && item.state === 'failed'
          ? {
              ...item,
              id: crypto.randomUUID(),
              state: 'queued',
              attempts: 0,
              createdAt: Date.now(),
            }
          : item,
      ),
    );
  }
  function retryOutbox(id: string) {
    // An explicit retry is a new send attempt, so it gets a new idempotency key.
    setOutbox((items) =>
      items.map((item) =>
        item.id === id
          ? {
              ...item,
              id: crypto.randomUUID(),
              state: 'queued',
              attempts: 0,
              createdAt: Date.now(),
            }
          : item,
      ),
    );
  }
  // Optimistic bubbles for this thread. Once a reply is dispatched, the list
  // poll can return its server row before the send call resolves, so each
  // dispatched bubble hides behind at most one matching server row.
  const claimedRows = new Set<string>();
  const visibleOutbox = outbox.filter((item) => {
    if (item.context !== draftContext) return false;
    const dispatched =
      item.state === 'sent' || (item.state === 'queued' && send.variables?.id === item.id);
    if (!dispatched) return true;
    const row = messageRows.find(
      (message) =>
        !claimedRows.has(message.id) &&
        (item.messageId
          ? message.id === item.messageId
          : message.direction === 'OUTBOUND' &&
            message.body === item.body &&
            Date.parse(message.sent_at) >= item.createdAt - 60_000),
    );
    if (!row) return true;
    claimedRows.add(row.id);
    return false;
  });
  const queuedHere = visibleOutbox.filter((item) => item.state === 'queued').length;
  const acknowledge = useMutation({
    meta: { toast: false },
    mutationFn: acknowledgeUnknownWhatsAppMessage,
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['shared-inbox-messages', ...queryScope] });
      await queryClient.invalidateQueries({
        queryKey: ['personal-whatsapp-status', ...queryScope],
      });
    },
    onError: () =>
      toast.add({
        type: 'error',
        title: 'Unable to acknowledge message',
        description: 'Please try again.',
      }),
  });

  if (!hasWorkspacePermission(session, 'message.view')) {
    return <InboxEmpty label="Messages are not available for your role" />;
  }

  if (conversations.isPending) return <InboxSkeleton embedded={embedded} />;

  return (
    <div
      ref={embedded ? undefined : fillViewport}
      className={`mx-auto w-full ${embedded ? 'space-y-4' : 'flex flex-col gap-3'}`}
      // First paint only; the measured height replaces it before the frame shows.
      style={!embedded ? { height: 'calc(100vh / var(--canvas-zoom, 1) - 104px)' } : undefined}
    >
      <div className="flex shrink-0 flex-wrap items-start justify-between gap-3 sm:items-end">
        <div>
          <h2
            className={
              embedded
                ? 'text-lg font-semibold text-heading'
                : 'text-heading text-2xl font-bold tracking-tight md:text-[28px]'
            }
          >
            {leadId ? 'This lead’s conversations' : 'Customer inbox'}
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">
            {historyLeadId
              ? 'Only messages assigned to this enquiry are shown.'
              : 'Select a conversation, then choose an enquiry on the right to view its messages.'}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {/* Linking is a personal-channel action, so it stays off Official
              WhatsApp and Messenger. It has to be reachable from the default
              "All connected channels" view as well, or someone who has never
              linked cannot find it: the button was the only way to discover the
              feature, and it was hidden behind a filter they had no reason to
              pick first. */}
          {(channel === 'WHATSAPP_PERSONAL' || channel === 'all') &&
            ['telecaller', 'sales-consultant'].includes(role) &&
            hasWorkspacePermission(session, 'message.send') && (
              <PersonalWhatsAppDialog scope={queryScope} />
            )}
          <CustomerMatchDialog
            key={`inbox-customer-match-${matchableLead.data?.id ?? 'none'}`}
            lead={matchableLead.data ?? null}
            open={linkingCustomer && Boolean(matchableLead.data)}
            canCreate={hasWorkspacePermission(session, 'customer.create')}
            onOpenChange={setLinkingCustomer}
            onResolved={() => {
              void queryClient.invalidateQueries({
                queryKey: ['inbox-matchable-lead', ...queryScope],
              });
              void queryClient.invalidateQueries({ queryKey: ['shared-inbox', ...queryScope] });
              void queryClient.invalidateQueries({
                queryKey: ['personal-whatsapp-status', ...queryScope],
              });
              if (activeConversation) retryFailedInThread(activeConversation.id);
            }}
          />
          <PageRefreshButton />
        </div>
      </div>
      <Card
        className={`sales-consultant-list-card min-h-0 overflow-hidden border-slate-200/90 shadow-none ${embedded ? 'h-[680px]' : 'flex-1'}`}
      >
        <div className="grid h-full min-h-0 grid-rows-[minmax(0,1fr)] lg:grid-cols-[288px_minmax(0,1fr)_308px]">
          <aside
            className={`${selectedId ? 'hidden lg:flex' : 'flex'} min-h-0 flex-col border-r border-slate-200/80 bg-white`}
          >
            <div className="shrink-0 space-y-2 border-b border-slate-100 bg-white p-3">
              <div className="relative">
                <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-slate-400" />
                <Input
                  value={search}
                  onChange={(event) => {
                    setSearch(event.target.value);
                    setSelectedId(null);
                  }}
                  className="h-9 pr-8 pl-9 text-sm"
                  placeholder="Search customer or mobile"
                />
                {search && (
                  <button
                    type="button"
                    aria-label="Clear search"
                    onClick={() => {
                      setSearch('');
                      setSelectedId(null);
                    }}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
                  >
                    <X className="size-3.5" />
                  </button>
                )}
              </div>
              <Select
                value={channel}
                onValueChange={(value) => {
                  setChannel(value);
                  setSelectedId(null);
                }}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All connected channels</SelectItem>
                  <SelectItem value="WHATSAPP_BUSINESS">Official WhatsApp</SelectItem>
                  <SelectItem value="WHATSAPP_PERSONAL">My WhatsApp</SelectItem>
                  <SelectItem value="INSTAGRAM_MESSAGING">Instagram</SelectItem>
                  <SelectItem value="FACEBOOK_MESSENGER">Facebook Messenger</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div
              key={`${debouncedSearch}:${channel}`}
              className="min-h-0 flex-1 overflow-y-auto"
              onScroll={(event) => {
                const node = event.currentTarget;
                if (
                  node.scrollHeight - node.scrollTop - node.clientHeight < 100 &&
                  conversations.hasNextPage &&
                  !conversations.isFetching
                )
                  void conversations.fetchNextPage();
              }}
            >
              {conversations.isPending || searchingConversations ? (
                <div className="p-5 text-sm text-muted-foreground">
                  {searchingConversations ? 'Searching conversations…' : 'Loading conversations…'}
                </div>
              ) : conversations.isError ? (
                <p role="alert" className="p-4 text-sm text-destructive">
                  Conversations could not be loaded. Try Refresh.
                </p>
              ) : conversationRows.length ? (
                conversationRows.map((conversation) => (
                  <ConversationListItem
                    key={conversation.id}
                    conversation={conversation}
                    active={activeConversation?.id === conversation.id}
                    onClick={() => setSelectedId(conversation.id)}
                  />
                ))
              ) : canStartChat && leadSearch.length >= 2 ? (
                <p className="px-4 py-3 text-xs text-muted-foreground">
                  No conversations match “{leadSearch}”.
                </p>
              ) : (
                <InboxEmpty label="No conversations found" />
              )}
              {canStartChat && leadSearch.length >= 2 && !conversations.isPending && (
                <section className="border-t bg-white">
                  <p className="px-4 pb-1 pt-3 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                    Start a chat with a lead
                  </p>
                  {leadMatches.isPending ? (
                    <p className="px-4 py-3 text-xs text-muted-foreground">Searching leads…</p>
                  ) : leadMatches.isError ? (
                    <p role="alert" className="px-4 py-3 text-xs text-destructive">
                      Leads could not be searched. Try again.
                    </p>
                  ) : startableLeads.length ? (
                    startableLeads.map(({ lead, channels }) => (
                      <div key={lead.id} className="border-b px-4 py-3 last:border-b-0">
                        <p className="truncate text-sm font-semibold">{lead.customer_name}</p>
                        <p className="mt-0.5 truncate text-xs text-muted-foreground">
                          {[lead.phone, lead.interested_model].filter(Boolean).join(' · ')}
                        </p>
                        <div className="mt-2 flex flex-wrap gap-1.5">
                          {channels.map((option) => (
                            <Button
                              key={option}
                              size="sm"
                              variant="outline"
                              className="h-7 px-2 text-xs"
                              disabled={startChat.isPending}
                              onClick={() => startChat.mutate({ leadId: lead.id, channel: option })}
                            >
                              <MessageCircleMore className="size-3.5" />
                              {channels.length > 1 ? channelLabel(option) : 'Chat'}
                            </Button>
                          ))}
                        </div>
                      </div>
                    ))
                  ) : (
                    <p className="px-4 py-3 text-xs text-muted-foreground">
                      No other leads match “{leadSearch}”.
                    </p>
                  )}
                </section>
              )}
            </div>
            <div className="flex shrink-0 items-center justify-between border-t bg-white p-3 text-xs text-muted-foreground">
              <span>
                {conversationRows.length} of{' '}
                {searchingConversations ? 0 : (conversations.data?.pages[0]?.total ?? 0)}{' '}
                conversations
              </span>
              {conversations.hasNextPage && (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={conversations.isFetching}
                  onClick={() => void conversations.fetchNextPage()}
                >
                  {conversations.isFetchingNextPage ? 'Loading…' : 'Load more'}
                </Button>
              )}
            </div>
          </aside>
          <main
            className={`${selectedId ? 'flex' : 'hidden lg:flex'} min-h-0 flex-col bg-[#f8fafc]`}
          >
            {activeConversation ? (
              <>
                <div className="flex shrink-0 items-center justify-between gap-3 border-b border-slate-200/80 bg-white px-4 py-3">
                  <div className="flex min-w-0 items-center gap-2.5">
                    <Button
                      variant="ghost"
                      size="icon"
                      className="size-8 lg:hidden"
                      aria-label="Back to conversations"
                      onClick={() => setSelectedId(null)}
                    >
                      <ChevronLeft className="size-4" />
                    </Button>
                    <span
                      aria-hidden
                      className="hidden size-9 shrink-0 place-items-center rounded-full bg-slate-100 text-xs font-semibold text-slate-700 sm:grid"
                    >
                      {initialsFor(activeConversation.customer_name)}
                    </span>
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <p className="truncate text-sm font-semibold text-slate-900">
                          {activeConversation.customer_name}
                        </p>
                      </div>
                      <p className="mt-0.5 truncate text-xs text-slate-500">
                        {activeConversation.phone ?? 'Contact not available'} ·{' '}
                        {channelLabel(activeConversation.channel)}
                      </p>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    {/* In the header rather than above the oldest message: there
                        it was only reachable after scrolling the whole history. */}
                    {personalConversation && !readOnly && (
                      <Button
                        variant="outline"
                        size="sm"
                        className="h-8 text-xs"
                        disabled={
                          syncHistory.isPending || personalStatus.data?.status !== 'CONNECTED'
                        }
                        onClick={() =>
                          syncHistory.mutate({
                            id: activeConversation.id,
                            customerName: activeConversation.customer_name,
                          })
                        }
                        title={
                          personalStatus.data?.status === 'CONNECTED'
                            ? `Request older text messages only for ${activeConversation.customer_name}. Keep your phone online.`
                            : 'Connect My WhatsApp to sync this chat’s history.'
                        }
                      >
                        <RefreshCw
                          className={`size-3.5 ${
                            syncHistory.isPending &&
                            syncHistory.variables?.id === activeConversation.id
                              ? 'animate-spin'
                              : ''
                          }`}
                        />
                        {syncHistory.isPending &&
                        syncHistory.variables?.id === activeConversation.id
                          ? 'Requesting…'
                          : 'Sync chat'}
                      </Button>
                    )}
                    <Badge
                      variant={activeConversation.status === 'OPEN' ? 'success' : 'secondary'}
                      className="text-[11px] font-medium"
                    >
                      {activeConversation.status === 'OPEN' ? 'Open' : activeConversation.status}
                    </Badge>
                  </div>
                </div>
                <div className="shrink-0 max-h-48 overflow-y-auto px-4 pb-3 lg:hidden">
                  <InboxLeadContext
                    key={activeConversation.id}
                    conversation={activeConversation}
                    leadId={historyLeadId}
                    onViewLeadChange={viewLeadHistory}
                    disabled={outboxBusy || readOnly}
                    reviewLink={reviewLink}
                  />
                </div>
                <InboxMessageScroller
                  key={`${activeConversation.id}:${historyLeadId ?? 'all'}`}
                  identity={`${activeConversation.id}:${historyLeadId ?? 'all'}`}
                  count={messageRows.length + visibleOutbox.length}
                  newestId={visibleOutbox.at(-1)?.id ?? messageRows.at(-1)?.id}
                  hasMore={messages.hasNextPage}
                  fetching={messages.isFetching}
                  loadMore={() => messages.fetchNextPage()}
                >
                  {personalConversation && !readOnly && historyLeadId && (
                    <p className="text-center text-xs text-muted-foreground">
                      Synced history is shown under All enquiries.
                    </p>
                  )}
                  {messages.isPending ? (
                    <p className="text-sm text-muted-foreground">Loading messages…</p>
                  ) : messages.isError ? (
                    <p role="alert" className="text-sm text-destructive">
                      Messages could not be loaded.
                    </p>
                  ) : messageRows.length ? (
                    messageRows.map((message, index) => {
                      const prev = index > 0 ? messageRows[index - 1] : null;
                      const showDay =
                        !prev ||
                        new Date(prev.sent_at).toDateString() !==
                          new Date(message.sent_at).toDateString();
                      const outbound = message.direction === 'OUTBOUND';
                      const failed = outbound && message.delivery_status === 'FAILED';
                      return (
                        <div key={message.id} className="space-y-2.5">
                          {showDay && (
                            <div className="flex justify-center py-1">
                              <span className="rounded-full border border-slate-200/80 bg-white px-2.5 py-0.5 text-[11px] font-medium text-slate-500">
                                {formatDayLabel(message.sent_at)}
                              </span>
                            </div>
                          )}
                          <div className={`flex ${outbound ? 'justify-end' : 'justify-start'}`}>
                            <div
                              className={`max-w-[78%] min-w-0 rounded-xl px-3.5 py-2.5 text-sm ${
                                failed
                                  ? 'border border-red-200 bg-red-50/90 text-slate-900'
                                  : outbound
                                    ? 'border border-blue-200/75 bg-[#eaf2ff] text-slate-900'
                                    : 'border border-slate-200/80 bg-white text-slate-900 shadow-2xs'
                              }`}
                            >
                              {message.metadata.message_type === 'template' && (
                                <p className="mb-1 flex items-center gap-1 text-[10px] font-semibold uppercase tracking-wide text-blue-700">
                                  <FileText className="size-3" /> Template
                                </p>
                              )}
                              <p className="leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]">
                                {message.body ?? 'Attachment or provider event'}
                              </p>
                              {personalConversation && message.delivery_status === 'UNKNOWN' && (
                                <p className="mt-2 text-[11px] text-slate-600">
                                  WhatsApp has not confirmed this yet. It updates by itself when
                                  confirmed. If it never arrived, check your phone:
                                </p>
                              )}
                              {personalConversation && message.delivery_status === 'UNKNOWN' && (
                                <Button
                                  variant="outline"
                                  size="sm"
                                  className="mt-2 h-7 text-xs"
                                  disabled={acknowledge.isPending}
                                  onClick={() => acknowledge.mutate(message.id)}
                                >
                                  I checked this message on my phone
                                </Button>
                              )}
                              <div className="mt-1.5 flex items-center justify-between gap-3 text-[10px] text-slate-500">
                                {!historyLeadId && typeof message.metadata.lead_id === 'string' ? (
                                  <Link
                                    className="inline-flex items-center gap-0.5 rounded bg-slate-900/[0.06] px-1.5 py-0.5 font-medium text-slate-600 transition-colors hover:bg-slate-900/10 hover:text-slate-900"
                                    href={`/${role}/leads/${message.metadata.lead_id}`}
                                  >
                                    Lead {message.metadata.lead_id.slice(0, 8)}
                                    <ArrowUpRight className="size-2.5" />
                                  </Link>
                                ) : (
                                  <span />
                                )}
                                <span className="inline-flex items-center gap-1.5">
                                  {new Intl.DateTimeFormat('en-IN', {
                                    hour: '2-digit',
                                    minute: '2-digit',
                                  }).format(new Date(message.sent_at))}
                                  {outbound && <MessageStatus status={message.delivery_status} />}
                                </span>
                              </div>
                            </div>
                          </div>
                        </div>
                      );
                    })
                  ) : visibleOutbox.length ? null : (
                    <InboxEmpty label="No messages in this conversation" />
                  )}
                  {visibleOutbox.map((item) => (
                    <div key={item.id} className="flex justify-end" aria-live="polite">
                      <div
                        className={`max-w-[78%] min-w-0 rounded-xl px-3.5 py-2.5 text-sm text-slate-900 ${
                          item.state === 'failed'
                            ? 'border border-red-200 bg-red-50/90'
                            : 'border border-blue-200/75 bg-[#eaf2ff]'
                        }`}
                      >
                        <p className="leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]">
                          {item.body}
                        </p>
                        <p className="mt-1.5 flex justify-end text-[10px] text-slate-500">
                          <MessageStatus
                            status={
                              item.state === 'failed'
                                ? 'FAILED'
                                : item.state === 'sent'
                                  ? (item.status ?? 'SENT')
                                  : 'SENDING'
                            }
                          />
                        </p>
                        {item.state === 'failed' && (
                          <div className="mt-2 flex justify-end gap-2">
                            <Button
                              size="sm"
                              variant="ghost"
                              className="h-7 text-xs"
                              onClick={() =>
                                setOutbox((items) => items.filter((entry) => entry.id !== item.id))
                              }
                            >
                              Remove
                            </Button>
                            <Button
                              size="sm"
                              variant="outline"
                              className="h-7 text-xs"
                              onClick={() => retryOutbox(item.id)}
                            >
                              Retry
                            </Button>
                          </div>
                        )}
                      </div>
                    </div>
                  ))}
                </InboxMessageScroller>
                <div className="shrink-0 border-t border-slate-200/80 bg-white px-3.5 py-3">
                  {(personalConversation || canCompose || canSendBusiness) && (
                    <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500">
                      <div className="space-y-0.5">
                        {personalConversation && (
                          <p>
                            My WhatsApp ·{' '}
                            <span className="font-medium text-slate-700">
                              {personalStatus.data?.daily_sent ?? '—'} /{' '}
                              {personalStatus.data?.daily_limit ?? 50}
                            </span>{' '}
                            in 24h
                          </p>
                        )}
                        {personalConversation &&
                          personalStatus.data?.next_send_at &&
                          personalStatus.data.send_disabled_reason ===
                            'PERSONAL_WHATSAPP_RATE_LIMITED' && (
                            <p className="text-amber-700">
                              Next message available{' '}
                              {new Date(personalStatus.data.next_send_at).toLocaleTimeString()}
                            </p>
                          )}
                      </div>
                      {((personalConversation &&
                        !readOnly &&
                        hasWorkspacePermission(session, 'message.send') &&
                        canCompose) ||
                        (canSendBusiness &&
                          !businessWindowClosed &&
                          replyTemplates.data?.templates.length)) && (
                        <Button
                          type="button"
                          size="sm"
                          variant={quickTrayOpen ? 'secondary' : 'ghost'}
                          className="h-7 gap-1.5 px-2 text-xs font-medium text-slate-600 hover:text-slate-900"
                          onClick={() =>
                            setQuickTrayContext((current) =>
                              current === draftContext ? null : draftContext,
                            )
                          }
                        >
                          {personalConversation ? (
                            <Zap className="size-3.5 text-amber-500" />
                          ) : (
                            <FileText className="size-3.5 text-emerald-600" />
                          )}
                          {personalConversation ? 'Quick replies' : 'Templates'}
                        </Button>
                      )}
                    </div>
                  )}
                  {quickTrayOpen && (
                    <div className="mb-2.5 rounded-lg border border-slate-200 bg-slate-50/80 p-2.5">
                      <div className="mb-2 flex items-center justify-between">
                        <p className="text-xs font-semibold text-slate-800">
                          {personalConversation
                            ? 'Insert a quick reply'
                            : 'Send an approved template'}
                        </p>
                        <button
                          type="button"
                          aria-label="Close quick replies"
                          onClick={() => setQuickTrayContext(null)}
                          className="rounded p-0.5 text-slate-400 hover:bg-slate-200/60 hover:text-slate-700"
                        >
                          <X className="size-3.5" />
                        </button>
                      </div>
                      {personalConversation ? (
                        <PersonalWhatsAppTemplatePicker
                          key={`${draftContext}:tray`}
                          conversationId={activeConversation.id}
                          disabled={!canCompose}
                          embedded
                          compact
                          onUse={(body) => {
                            setDraftConversation(draftContext);
                            setDraft(body);
                            setQuickTrayContext(null);
                            composerRef.current?.focus();
                          }}
                        />
                      ) : canSendBusiness ? (
                        <WhatsAppBusinessTemplatePanel
                          state={replyTemplates.data}
                          isPending={replyTemplates.isPending}
                          isError={replyTemplates.isError}
                          onRetry={() => void replyTemplates.refetch()}
                          disabled={Boolean(
                            historyLeadId && activeConversation.lead_id !== historyLeadId,
                          )}
                          embedded
                          compact
                          onPick={(templateId) => {
                            setQuickTrayContext(null);
                            setTemplateDialog({ templateId });
                          }}
                        />
                      ) : null}
                    </div>
                  )}
                  {(!online ||
                    queuedHere > 0 ||
                    (personalConversation &&
                      personalReason === 'PERSONAL_WHATSAPP_DISCONNECTED')) && (
                    <p
                      className="mb-2 flex items-center gap-1.5 text-xs text-muted-foreground"
                      aria-live="polite"
                    >
                      {online ? (
                        <RefreshCw className="size-3 animate-spin" />
                      ) : (
                        <WifiOff className="size-3" />
                      )}
                      {!online
                        ? `You're offline. ${queuedHere ? `${queuedHere} message${queuedHere === 1 ? '' : 's'} will` : 'Messages will'} send when you're back online.`
                        : personalConversation &&
                            personalReason === 'PERSONAL_WHATSAPP_DISCONNECTED'
                          ? `Reconnecting to WhatsApp…${queuedHere ? ` ${queuedHere} message${queuedHere === 1 ? '' : 's'} will send automatically.` : ''}`
                          : `Syncing ${queuedHere} message${queuedHere === 1 ? '' : 's'}…`}
                    </p>
                  )}
                  {pausedUntil && (
                    <div className="mb-2 flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2.5 text-xs text-amber-900">
                      <Clock3 className="mt-0.5 size-3.5 shrink-0" />
                      <p>
                        Sending is paused until{' '}
                        {new Date(pausedUntil).toLocaleTimeString([], {
                          hour: '2-digit',
                          minute: '2-digit',
                        })}{' '}
                        after repeated WhatsApp failures. Messages you type wait and send
                        automatically after that.
                      </p>
                    </div>
                  )}
                  {personalConversation && (sendDenied || leadUnlinked) && (
                    <div className="mb-2 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2.5">
                      <p className="min-w-0 flex-1 text-xs text-amber-900">
                        {sendDenied
                          ? leadUnlinked
                            ? 'This number already belongs to a customer, so WhatsApp can’t send until this lead is linked to them. Convert it to a customer, then the message is sent again.'
                            : linkableLeads.length && contactRecords.data
                              ? `WhatsApp can’t tell who this is: the number is also on ${linkableLeads.length} older lead${linkableLeads.length === 1 ? '' : 's'} not linked to ${contactRecords.data.customer_name ?? 'this customer'}.${contactRecords.data.other_customer_count ? ' It is on another customer too; resolve that one in Customer 360.' : ''}`
                              : 'This number is on more than one customer or lead. Link them to one customer in Customer 360, then retry.'
                          : 'This lead isn’t a customer yet. Convert it so its WhatsApp chat stays with one customer.'}
                        {sendDenied && !leadUnlinked && linkableLeads.length ? (
                          <span className="mt-1.5 block space-y-0.5">
                            {linkableLeads.map((lead) => (
                              <span key={lead.id} className="block text-amber-800">
                                · {lead.customer_name}
                                {lead.interested_model ? ` · ${lead.interested_model}` : ''} ·{' '}
                                {new Date(lead.created_at).toLocaleDateString()}
                              </span>
                            ))}
                          </span>
                        ) : null}
                        {linkOutcome && linkOutcome.failed > 0 ? (
                          <span className="mt-1.5 block text-red-700">
                            Linked {linkOutcome.linked}; {linkOutcome.failed} could not be linked
                            (you may not have access to {linkOutcome.failed === 1 ? 'it' : 'them'}).
                          </span>
                        ) : null}
                      </p>
                      <div className="flex gap-2">
                        {sendDenied &&
                          !leadUnlinked &&
                          linkableLeads.length > 0 &&
                          contactRecords.data?.customer_id && (
                            <Button
                              size="sm"
                              disabled={linkLeads.isPending}
                              onClick={() =>
                                linkLeads.mutate({
                                  conversationId: activeConversation.id,
                                  customerId: contactRecords.data!.customer_id!,
                                  customerName:
                                    contactRecords.data!.customer_name ?? 'this customer',
                                  leads: linkableLeads,
                                })
                              }
                            >
                              <UserRound className="size-4" />
                              {linkLeads.isPending
                                ? 'Linking…'
                                : `Link ${linkableLeads.length === 1 ? 'it' : `these ${linkableLeads.length}`} to ${contactRecords.data.customer_name ?? 'this customer'}`}
                            </Button>
                          )}
                        {sendDenied && !leadUnlinked && (
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => retryFailedInThread(activeConversation.id)}
                          >
                            Retry
                          </Button>
                        )}
                        {leadUnlinked && canLinkCustomer && (
                          <Button size="sm" onClick={() => setLinkingCustomer(true)}>
                            <UserRound className="size-4" /> Convert to customer
                          </Button>
                        )}
                      </div>
                    </div>
                  )}
                  {threadNotice && !sendDenied && (
                    <div className="mb-2 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2.5">
                      <p className="min-w-0 flex-1 text-xs text-red-900">
                        Message was not sent. {sendFailureReason(threadNotice)}
                      </p>
                      <div className="flex gap-2">
                        <Button size="sm" variant="ghost" onClick={() => setSendNotice(null)}>
                          Dismiss
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => retryFailedInThread(activeConversation.id)}
                        >
                          Retry
                        </Button>
                      </div>
                    </div>
                  )}
                  {businessWindowClosed ? (
                    <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2.5">
                      <p className="min-w-0 flex-1 text-xs text-amber-900">
                        The 24-hour reply window is closed. Send an approved template first; you can
                        type freely once {activeConversation.customer_name} replies.
                      </p>
                      <Button
                        size="sm"
                        disabled={!replyTemplates.data?.templates.length}
                        onClick={() => setTemplateDialog({ templateId: null })}
                      >
                        <FileText className="size-4" /> Send template
                      </Button>
                    </div>
                  ) : canCompose ? (
                    <div className="flex items-end gap-2">
                      <Textarea
                        ref={composerRef}
                        rows={1}
                        value={visibleDraft}
                        onChange={(event) => {
                          setDraftConversation(draftContext);
                          setDraft(event.target.value);
                        }}
                        placeholder="Type a message…"
                        maxLength={
                          personalConversation
                            ? 1500
                            : activeConversation.channel === 'INSTAGRAM_MESSAGING'
                              ? 1000
                              : activeConversation.channel === 'FACEBOOK_MESSENGER'
                                ? 2000
                                : 4096
                        }
                        className="max-h-32 !min-h-10 resize-none rounded-lg border-slate-200 py-2.5 text-sm leading-5"
                        onKeyDown={(event) => {
                          if (event.key === 'Enter' && !event.shiftKey) {
                            event.preventDefault();
                            sendReply();
                          }
                        }}
                      />
                      <Button
                        size="icon"
                        className="size-10 shrink-0 rounded-lg"
                        disabled={!visibleDraft.trim()}
                        aria-label="Send message"
                        onClick={sendReply}
                      >
                        <Send className="size-4" />
                      </Button>
                    </div>
                  ) : null}
                  {canCompose && !businessWindowClosed && (
                    <div className="mt-1.5 flex items-center justify-between gap-2 text-[11px] text-slate-400">
                      <span>
                        {socialConversation && socialWindowExpiresAt
                          ? `Reply window open until ${formatWindowExpiry(socialWindowExpiresAt)}.`
                          : businessConversation && replyTemplates.data?.window_open
                            ? `Reply window open until ${formatWindowExpiry(replyTemplates.data.window_expires_at)}.`
                            : 'Enter to send · Shift+Enter for new line'}
                      </span>
                    </div>
                  )}
                  {businessWindowClosed || canCompose ? null : (
                    <p className="text-xs text-muted-foreground">
                      {historyLeadId && activeConversation.lead_id !== historyLeadId
                        ? 'This is earlier history for this lead. Choose “Work on this lead” before sending new messages here.'
                        : personalConversation
                          ? personalStatus.isError
                            ? 'Connection status is unavailable. Sending is disabled until it can be verified.'
                            : (personalWhatsAppReason(personalStatus.data?.send_disabled_reason) ??
                              'Checking your connection…')
                          : socialConversation && !socialWindowOpen
                            ? `Meta allows a ${channelLabel(activeConversation.channel)} reply only within 24 hours of the customer's last message. Reply in ${channelLabel(activeConversation.channel)} itself, or wait for the customer to write again.`
                            : 'You do not have permission to send from this conversation.'}
                    </p>
                  )}
                  {canSendBusiness && session?.organizationId && (
                    <WhatsAppTemplateSendDialog
                      open={templateDialog !== null}
                      onOpenChange={(open) => {
                        if (!open) setTemplateDialog(null);
                      }}
                      state={replyTemplates.data}
                      initialTemplateId={templateDialog?.templateId ?? null}
                      organizationId={session.organizationId}
                      conversationId={activeConversation.id}
                      expectedLeadId={activeConversation.lead_id}
                      customerName={activeConversation.customer_name}
                      onSent={() => {
                        salesConsultantCache.invalidate('inbox.message.sent');
                        void queryClient.invalidateQueries({
                          queryKey: ['shared-inbox-messages', ...queryScope],
                        });
                        void queryClient.invalidateQueries({
                          queryKey: ['shared-inbox', ...queryScope],
                        });
                      }}
                    />
                  )}
                </div>
              </>
            ) : (
              <InboxEmpty label="Select a conversation" />
            )}
          </main>
          <aside className="hidden min-h-0 flex-col border-l border-slate-200/80 bg-white lg:flex">
            {activeConversation ? (
              <>
                <div className="shrink-0 space-y-3 border-b border-slate-100 p-4">
                  <div className="flex items-center gap-3">
                    <span
                      aria-hidden
                      className="grid size-10 shrink-0 place-items-center rounded-full bg-primary/10 text-xs font-semibold text-primary"
                    >
                      {initialsFor(activeConversation.customer_name)}
                    </span>
                    <div className="min-w-0">
                      <p className="truncate text-sm font-semibold text-slate-900">
                        {activeConversation.customer_name}
                      </p>
                      <p className="truncate text-xs text-slate-500">
                        {activeConversation.phone ?? '—'}
                      </p>
                    </div>
                  </div>
                  {(activeConversation.customer_id || activeConversation.lead_id) && (
                    <div className="grid grid-cols-2 gap-2">
                      {activeConversation.customer_id && (
                        <Button asChild size="sm" variant="outline" className="h-8 text-xs">
                          <Link href={`/${role}/customers/${activeConversation.customer_id}`}>
                            Customer 360
                          </Link>
                        </Button>
                      )}
                      {activeConversation.lead_id && (
                        <Button asChild size="sm" variant="outline" className="h-8 text-xs">
                          <Link href={`/${role}/leads/${activeConversation.lead_id}`}>
                            Lead details
                          </Link>
                        </Button>
                      )}
                    </div>
                  )}
                </div>
                {canSendBusiness ||
                (personalConversation &&
                  !readOnly &&
                  hasWorkspacePermission(session, 'message.send')) ? (
                  <Tabs
                    value={detailTab}
                    onValueChange={(value) => setDetailTab(value as 'details' | 'replies')}
                    className="flex min-h-0 flex-1 flex-col gap-0"
                  >
                    <div className="shrink-0 border-b border-slate-100 px-4 py-2.5">
                      <TabsList className="grid w-full grid-cols-2">
                        <TabsTrigger value="details" className="text-xs">
                          Details
                        </TabsTrigger>
                        <TabsTrigger value="replies" className="text-xs">
                          {personalConversation ? 'Quick replies' : 'Templates'}
                        </TabsTrigger>
                      </TabsList>
                    </div>
                    <TabsContent
                      value="details"
                      className={`min-h-0 flex-1 space-y-4 overflow-y-auto p-4 ${hasVoiceDesk ? 'pb-16' : ''}`}
                    >
                      <ConversationDetailsBody
                        conversation={activeConversation}
                        leadId={historyLeadId}
                        onViewLeadChange={viewLeadHistory}
                        disabled={outboxBusy || readOnly}
                        reviewLink={reviewLink}
                      />
                    </TabsContent>
                    <TabsContent
                      value="replies"
                      className={`min-h-0 flex-1 overflow-y-auto p-4 ${hasVoiceDesk ? 'pb-16' : ''}`}
                    >
                      {canSendBusiness ? (
                        <WhatsAppBusinessTemplatePanel
                          state={replyTemplates.data}
                          isPending={replyTemplates.isPending}
                          isError={replyTemplates.isError}
                          onRetry={() => void replyTemplates.refetch()}
                          disabled={Boolean(
                            historyLeadId && activeConversation.lead_id !== historyLeadId,
                          )}
                          embedded
                          onPick={(templateId) => setTemplateDialog({ templateId })}
                        />
                      ) : (
                        <PersonalWhatsAppTemplatePicker
                          key={draftContext}
                          conversationId={activeConversation.id}
                          disabled={!canCompose}
                          embedded
                          onUse={(body) => {
                            setDraftConversation(draftContext);
                            setDraft(body);
                            composerRef.current?.focus();
                          }}
                        />
                      )}
                    </TabsContent>
                  </Tabs>
                ) : (
                  <div
                    className={`min-h-0 flex-1 space-y-4 overflow-y-auto p-4 ${hasVoiceDesk ? 'pb-16' : ''}`}
                  >
                    <ConversationDetailsBody
                      conversation={activeConversation}
                      leadId={historyLeadId}
                      onViewLeadChange={viewLeadHistory}
                      disabled={outboxBusy || readOnly}
                      reviewLink={reviewLink}
                    />
                  </div>
                )}
              </>
            ) : (
              <InboxEmpty label="Customer details" />
            )}
          </aside>
        </div>
      </Card>
    </div>
  );
}

function ConversationDetailsBody({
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
  return (
    <>
      <InboxLeadContext
        key={conversation.id}
        conversation={conversation}
        leadId={leadId}
        onViewLeadChange={onViewLeadChange}
        disabled={disabled}
        reviewLink={reviewLink}
      />
      <div className="grid grid-cols-2 gap-3 rounded-lg border border-slate-200/70 bg-slate-50/70 p-3">
        <Detail label="Channel" value={channelLabel(conversation.channel)} />
        <Detail label="Interested model" value={conversation.interested_model ?? '—'} />
        <div className="col-span-2">
          <Detail label="Assigned user" value={conversation.assigned_user_name ?? 'Unassigned'} />
        </div>
      </div>
    </>
  );
}

function Detail({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      <p className="text-[11px] font-medium text-slate-400">{label}</p>
      <p className="mt-0.5 truncate text-xs font-semibold text-slate-800">{value}</p>
    </div>
  );
}
