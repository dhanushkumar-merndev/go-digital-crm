'use client';

import { VoiceDialButton } from '@/features/calling/voice-dial-button';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useVirtualizer } from '@tanstack/react-virtual';
import {
  flexRender,
  getCoreRowModel,
  useReactTable,
  type Cell,
  type ColumnDef,
} from '@tanstack/react-table';
import {
  ArrowDown,
  ArrowRightLeft,
  ArrowUp,
  BadgeCheck,
  Building2,
  CalendarDays,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  ClockAlert,
  FileUp,
  Flame,
  MoreVertical,
  ListTodo,
  Pin,
  Phone,
  PhoneCall,
  Smartphone,
  Search,
  SlidersHorizontal,
  Star,
  Trash2,
  TriangleAlert,
  Undo2,
  UserRoundPlus,
  Users,
  X,
  Repeat2,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import Link from 'next/link';
import { leadSourceNames } from '@/config/lead-sources';
import { useCrmLists } from '@/features/crm-lists/crm-lists-api';
import { ReasonPicker } from '@/features/crm-lists/reason-picker';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { replaceQueryString } from '@/lib/navigation/replace-query-string';
import { focusRowHref, focusedRowClassName } from '@/lib/navigation/focus-row';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { SummaryToggle } from '@/components/domain/summary-toggle';
import { LeadWorkspaceSkeleton } from '@/components/skeletons/sales-consultant-skeletons';
import { useSalesConsultantCache } from '@/features/sales-consultant/sales-consultant-cache';
import { overdueTableRowClassName } from '@/components/shared/table-row-styles';
import { WhatsAppIcon } from '@/components/shared/whatsapp-icon';
import { RefreshFailedNotice } from '@/components/shared/refresh-failed-notice';
import { DateRangeDialog } from '@/components/shared/date-range-dialog';
import { retryRpcRead } from '@/lib/supabase/read-rpc';
import { isTransientSupabaseError } from '@/lib/supabase/transient-error';
import { AUTO_SALES_HANDOFF, SalesConsultantSelector } from './sales-consultant-selector';
import {
  hasWorkspacePermission,
  useWorkspaceSession,
  workspaceQueryScope,
} from '@/components/providers/workspace-session-provider';
import { Badge } from '@/components/ui/badge';
import { Skeleton } from '@/components/ui/skeleton';
import { toast } from '@/components/ui/toast';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { SearchSelect, type SearchSelectOption } from '@/components/ui/search-select';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { Textarea } from '@/components/ui/textarea';
import { useDebouncedValue } from '@/hooks/use-debounced-value';
import { roleHasNavigationSlug } from '@/config/navigation';
import type { PageSpec } from '@/lib/domain';
import {
  formatInternationalPhone,
  formatNationalPhone,
  toWhatsAppClickToChatUrl,
} from '@/lib/phone';
import { cn } from '@/lib/utils';
import { ErrorState } from '@/components/shared/page-states';
import { PageHeader, PageShell } from '@/components/shared/page-header';
import { kpiGridColumns } from '@/components/shared/kpi-grid';
import { FilterMetricCard } from '@/components/shared/filter-metric-card';
import { formatNumber } from '@/lib/format';
import { CustomerTelecmiCallDialog } from '@/features/customers/customer-360-actions';
import {
  CustomerMatchDialog,
  type MatchableLead,
} from '@/features/customers/customer-match-dialog';
import {
  FollowupCompleteDialog,
  WorkActionDialog,
  WorkCreateDialog,
  WorkEditDialog,
  appointmentTypes,
  type AppointmentType,
} from '@/features/work/workspace-dialogs';
import { fetchLeadOpenFollowup } from '@/features/work/workspace-api';
import { AutoCallLiveMark, AutoCallToggle } from '@/features/auto-call/auto-call-card';
import { InterestedModelPicker } from './interested-model-picker';
import {
  assignLead,
  createLead,
  fetchAssignableUsers,
  fetchLeadCreateOptions,
  fetchLeadPhone,
  fetchLeadPhoneHistory,
  fetchLeadWorkspaceMeta,
  fetchLeadWorkspaceRecords,
  toLeadMetaQuery,
  fetchLeadWorkspacePermissions,
  fetchPersonalLeadFlags,
  recordSalesLeadContact,
  recordTelecallerLeadContact,
  cancelSalesHandoff,
  reassignSalesHandoff,
  fetchSalesHandoffCandidates,
  transferLeadToSales,
  setPersonalLeadPreference,
  updateLead,
  type SalesHandoffCandidate,
  type PersonalLeadFlag,
  type PersonalLeadFlags,
  type LeadRecord,
  type LeadWorkspaceResult,
  type LeadWorkspaceRecords,
  type LeadWorkspacePermissions,
} from './lead-workspace-api';
import { LeadPeopleFilter } from './lead-people-filter';
import {
  getDefaultLeadStatus,
  getSalesMyLeadsDefaultStatus,
  isUuid,
  isLeadVersionConflict,
  leadBuyerTypeLabels,
  leadOverdueDirection,
  parseLeadQuery,
  resolveLeadSort,
  toLeadQueryString,
  type LeadBuyerTypeFilter,
  type LeadQuery,
  type LeadSort,
  type LeadStageFilter,
  type LeadStatusFilter,
  type LeadTemperatureFilter,
} from './lead-workspace-query';
import { leadStageVariant } from './lead-stage-variant';
import { SortHeader } from '@/components/shared/sort-header';
import { assignmentModeDescription, isAutomaticAssignmentMode } from './assignment-mode';
import { customerDetailHref, leadDetailHref } from '@/lib/navigation/record-links';
import {
  emptySavedLeadFilterValues,
  loadSavedLeadFilters,
  MAX_SAVED_LEAD_FILTERS,
  saveSavedLeadFilters,
  type SavedLeadFilter,
  type SavedLeadFilterValues,
  savedLeadFilterValues,
} from './saved-lead-filters';
import { requestDuplicateLeadDeletion } from './duplicate-lead-deletion-api';
import { LeadBulkImportDialog } from './lead-bulk-import-dialog';
import {
  leadWhatsAppErrorMessage,
  openLeadWhatsAppConversation,
  type LeadWhatsAppChannel,
} from './lead-whatsapp-api';
import {
  approvalRequestErrors,
  approvalSentToast,
} from '@/features/approvals/action-approvals-api';
import { platformErrorText } from '@/features/platform/reason-dialog';
import { lostNeedsBookingApproval } from './lost-booking-message';
import { LostLeadSummary } from './lost-lead-summary';
import {
  SendReviewRequestDialog,
  type ReviewTarget,
} from '@/features/reviews/send-review-request-dialog';
import { ExchangeRequestDialog } from '@/features/exchange/exchange-request-dialog';
import { leadTemperatureVariant } from '@/features/leads/lead-temperature-variant';
import { voiceCallingEnabled } from '@/features/calling/voice-flag';

const filterDayFormat = new Intl.DateTimeFormat('en-IN', { day: '2-digit', month: 'short' });

/** What a date-range filter button reads: the applied range, or a prompt. */
function dateRangeFilterLabel(from: string, to: string) {
  const day = (value: string) => filterDayFormat.format(new Date(`${value}T00:00:00`));
  if (from && to) return from === to ? day(from) : `${day(from)} – ${day(to)}`;
  if (from) return `From ${day(from)}`;
  if (to) return `Until ${day(to)}`;
  return 'Select Date Range';
}

const leadSources = leadSourceNames;

// Facebook, Instagram, Google Ads, Website and WhatsApp Business leads arrive
// through their integrations, so they are hidden from the hand-entry dialog for
// now. The filter list still uses the full canonical set.
const integrationOnlySources = new Set<(typeof leadSources)[number]>([
  'Facebook',
  'Instagram',
  'Google Ads',
  'Website',
  'WhatsApp Business',
]);
const manualEntrySources = leadSources.filter((item) => !integrationOnlySources.has(item));

const lifecycleOptions = [
  'New',
  'Contacted',
  'Qualified',
  'Appointment Scheduled',
  'Transferred to Sales',
  'Lost',
] as const;

// DORMANT is a suppression rather than a rung on the intent ladder, but it is
// set from the same menu because it is the same decision: how much contact
// this lead should get. See AGENTS.md 9.7.
const temperatureOptions = ['COLD', 'WARM', 'HOT', 'DORMANT'] as const;
// Pages above this size mount only the rows in view; 25 and 50 render normally.
const VIRTUALIZE_LEAD_ROWS_ABOVE = 50;
const LEAD_ROW_ESTIMATED_HEIGHT = 37;

function lifecycleOptionsForRole(role: string, currentStatus: string) {
  const allowed =
    role === 'sales-consultant'
      ? ['Appointment Scheduled', 'Lost']
      : role === 'telecaller'
        ? ['New', 'Contacted', 'Qualified', 'Lost']
        : [...lifecycleOptions];

  // A consultant can see the automatic handoff state as the current value,
  // but cannot select it. It is written only by the qualified-lead handoff.
  return Array.from(new Set([currentStatus, ...allowed]));
}

type PersonalLeadToggle = 'pinned' | 'starred';

type PersonalLeadView = 'all' | 'starred';

type LeadEditPreset = {
  lifecycleStatus?: string;
  temperature?: 'COLD' | 'WARM' | 'HOT' | 'DORMANT';
};

type LeadEditRequest = {
  lead: LeadRecord;
  preset?: LeadEditPreset;
};

type FollowupShortcut = {
  lead: LeadRecord;
  reason: string;
};

type AppointmentShortcut = {
  lead: LeadRecord;
  type: AppointmentType;
};

/**
 * An action the ladder holds back until the lead's open follow-up is resolved.
 * `resume` is the work that was pressed, replayed once the follow-up is closed.
 */
type PendingFollowupRequest = {
  lead: LeadRecord;
  actionLabel: string;
  resume: () => void;
};

// Shared frozen fallback: a fresh `{}` per render would re-run every memo keyed
// on the personal flag map.
const emptyPersonalLeadFlags: PersonalLeadFlags = Object.freeze({});

function parsePersonalLeadView(params: URLSearchParams): PersonalLeadView {
  const view = params.get('personal');
  return view === 'starred' ? view : 'all';
}

function shortId(value: string) {
  return value.slice(0, 8).toUpperCase();
}

function formatCompactDate(value: string | null) {
  if (!value) return '—';
  return new Intl.DateTimeFormat('en-IN', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(value));
}

function formatLeadAge(createdAt: string) {
  const minutes = Math.max(0, Math.floor((Date.now() - new Date(createdAt).getTime()) / 60_000));
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  if (days) return `${days}d ${hours % 24}h`;
  if (hours) return `${hours}h ${minutes % 60}m`;
  return `${minutes}m`;
}

const preFollowupStages = new Set([
  'New',
  'Contacted',
  'Sales Contacted',
  'Qualified',
  'Transferred to Sales',
]);

function leadStageLabel(value: string, hasFollowup = false) {
  return hasFollowup && preFollowupStages.has(value) ? 'Follow-up' : value;
}

/**
 * Where each lead stage opens, and the tab that guarantees the row is in the
 * list when it gets there.
 */
const stageFocusDestinations: Record<
  string,
  { slug: string; actionLabel: string; params?: Record<string, string> }
> = {
  'Follow-up': {
    slug: 'follow-ups',
    actionLabel: 'Open follow-ups',
    params: { status: 'all' },
  },
  'Appointment Scheduled': {
    slug: 'appointments',
    actionLabel: 'Open appointments',
    params: { status: 'all' },
  },
  'Test Drive': { slug: 'test-drives', actionLabel: 'Open test drives' },
  Quotation: { slug: 'quotations', actionLabel: 'Open quotations' },
  Booking: { slug: 'bookings', actionLabel: 'Open bookings' },
};

function StageBadge({
  value,
  href,
  actionLabel,
  customerName,
  isMuted = false,
}: {
  value: string;
  href: string;
  actionLabel: string;
  customerName: string;
  isMuted?: boolean;
}) {
  const variant = leadStageVariant(value);
  return (
    <Link
      href={href}
      className={cn(
        'inline-flex rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2',
        isMuted && 'opacity-60 grayscale-[30%]',
      )}
      aria-label={`${actionLabel} for ${customerName}`}
      title={`${actionLabel} for ${customerName}`}
    >
      <Badge
        variant={variant}
        className="cursor-pointer rounded px-2 py-0 text-[10px] hover:opacity-80"
      >
        {value}
      </Badge>
    </Link>
  );
}

/**
 * The connector down the left of an expanded phone group.
 *
 * Drawn per row, because each row is its own table cell and there is no single
 * element spanning the group to hang one line off. Two things make the separate
 * pieces read as one line: the trunk overhangs its row by a pixel at each end so
 * neighbouring rows overlap instead of leaving hairline seams at the joins, and
 * it sits above the row border rather than under it.
 *
 * Every child gets the same quarter-circle where the branch leaves the trunk.
 * Only the last one used to curve; the rest were flat stubs, which read as
 * detached dashes beside the line rather than as branches off it. On the last
 * child the trunk stops at the curve, so nothing overshoots past the final row.
 */
function PhoneGroupBranch({ isLast }: { isLast: boolean }) {
  if (isLast) {
    return (
      <>
        <div className="pointer-events-none absolute left-[11px] -top-6 z-[1] h-[calc(50%+19px)] w-[2px] bg-blue-500" />
        <svg
          className="pointer-events-none absolute left-[11px] top-[calc(50%-6px)] z-[1] h-[8px] w-[14px] overflow-visible text-blue-500"
          viewBox="0 0 14 8"
          fill="none"
          aria-hidden="true"
        >
          <path
            d="M 1 0 V 1 A 5 5 0 0 0 6 6 H 14"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </>
    );
  }

  return (
    <>
      <div className="pointer-events-none absolute -bottom-6 left-[11px] -top-6 z-[1] w-[2px] bg-blue-500" />
      <div className="pointer-events-none absolute left-[11px] top-1/2 -translate-y-1/2 z-[1] h-[2px] w-[14px] bg-blue-500" />
    </>
  );
}

function TemperatureBadge({ value }: { value: LeadRecord['temperature'] }) {
  // DORMANT is do-not-disturb, not a colder COLD, so it gets its own styling
  // rather than reading as an ordinary cold lead. See AGENTS.md 9.7.
  // No temperature is "Not set", as on lead detail: showing COLD would claim a
  // rating nobody gave, and the COLD filter does not match these leads.
  if (!value)
    return (
      <Badge variant="outline" className="rounded px-2 py-0 text-[10px] text-muted-foreground">
        Not set
      </Badge>
    );
  return (
    <Badge variant={leadTemperatureVariant(value)} className="rounded px-2 py-0 text-[10px]">
      {value}
    </Badge>
  );
}

function leadShare(part: number, whole: number) {
  if (whole <= 0) return 0;
  return Math.round((part / whole) * 1000) / 10;
}

type SalesLeadMetricCard = {
  status: LeadStatusFilter;
  label: string;
  value: number;
  icon: LucideIcon;
  chip: string;
  rate: number;
  helper: string;
  good: boolean;
  neutral?: boolean;
  footnote: string;
};

/**
 * The canonical Leads summary, identical in label and order for every role:
 * total, today's intake, the two overdue work-states, hot leads and the
 * follow-up stage. Only the filter each tile applies differs, because a Sales
 * Consultant's "new" and "pending" are measured from the handoff, not from the
 * enquiry. Every tile filters the list to the leads it counts.
 */
function leadMetricCards(role: string, kpis: LeadWorkspaceResult['kpis']): SalesLeadMetricCard[] {
  const sales = role === 'sales-consultant';
  const telecaller = role === 'telecaller';
  // A lead handed to Sales has left the telecaller's queue. A consultant keeps a
  // booked lead, and a manager still oversees it, so only lost ones drop out.
  const active = Math.max(
    0,
    kpis.total - kpis.lost_count - (telecaller ? kpis.transferred_to_sales_count : 0),
  );
  const newToday = sales ? kpis.sales_new_today : kpis.new_today;
  const pending = sales ? kpis.sales_pending : kpis.pending;
  return [
    {
      status: 'all',
      label: 'Total leads',
      value: kpis.total,
      icon: Users,
      chip: 'bg-violet-50 text-violet-600',
      rate: leadShare(active, kpis.total),
      helper: telecaller ? 'still with you' : 'still active',
      good: true,
      neutral: kpis.total === 0,
      footnote: `${formatNumber(telecaller ? kpis.transferred_to_sales_count : kpis.booking)} ${telecaller ? 'transferred' : 'booked'} · ${formatNumber(kpis.lost_count)} lost`,
    },
    {
      status: sales ? 'sales-new' : 'new-today',
      label: 'New today',
      value: newToday,
      icon: UserRoundPlus,
      chip: 'bg-blue-50 text-blue-600',
      rate: leadShare(newToday, kpis.total),
      helper: 'of all leads',
      good: true,
      footnote: sales ? 'Handed to you today' : 'Enquiries that came in today',
    },
    {
      status: sales ? 'sales-pending' : 'pending',
      label: 'Pending',
      value: pending,
      icon: ClockAlert,
      chip: 'bg-amber-50 text-amber-600',
      rate: leadShare(pending, kpis.total),
      helper: 'need attention',
      // Zero is the good state for the overdue tiles.
      good: pending === 0,
      neutral: kpis.total === 0,
      footnote: sales ? 'No sales action recorded yet' : 'No call logged against the lead yet',
    },
    {
      status: 'sla-risk',
      label: 'SLA risk',
      value: kpis.sla_risk,
      icon: TriangleAlert,
      chip: 'bg-rose-50 text-rose-600',
      rate: leadShare(kpis.sla_risk, kpis.total),
      helper: 'past the SLA',
      good: kpis.sla_risk === 0,
      neutral: kpis.total === 0,
      footnote: 'Uncontacted beyond the configured SLA',
    },
    {
      status: 'hot',
      label: 'Hot leads',
      value: kpis.hot,
      icon: Flame,
      chip: 'bg-orange-50 text-orange-600',
      rate: leadShare(kpis.hot, kpis.total),
      helper: 'high priority',
      good: true,
      footnote: 'Customer ready to buy',
    },
    {
      status: 'follow-up',
      label: 'Follow-up',
      value: kpis.follow_up,
      icon: CalendarDays,
      chip: 'bg-emerald-50 text-emerald-600',
      rate: leadShare(kpis.follow_up, kpis.total),
      helper: 'of all leads',
      good: true,
      footnote: 'Next step is a scheduled follow-up',
    },
  ];
}

function transientLeadTabs(
  kpis: LeadWorkspaceResult['kpis'],
): Array<{ label: string; value: LeadStatusFilter; count: number }> {
  return [
    { label: 'SLA risk', value: 'sla-risk', count: kpis.sla_risk },
    { label: 'Hot', value: 'hot', count: kpis.hot },
    { label: 'New today', value: 'new-today', count: kpis.new_today },
    { label: 'Follow-up', value: 'follow-up', count: kpis.follow_up },
  ];
}

function LeadStatusTabs({
  data,
  query,
  role,
  personalView,
  onStatusChange,
  onPersonalViewChange,
  summaryOpen,
  onSummaryToggle,
}: {
  data: LeadWorkspaceResult;
  query: LeadQuery;
  role: string;
  personalView: PersonalLeadView;
  onStatusChange: (status: LeadStatusFilter) => void;
  onPersonalViewChange: (view: PersonalLeadView) => void;
  summaryOpen?: boolean;
  onSummaryToggle?: () => void;
}) {
  const generalTabs: Array<{ label: string; value: LeadStatusFilter; count: number }> = [
    { label: 'All', value: 'all', count: data.kpis.total },
    { label: 'New', value: 'new', count: data.kpis.new_count },
    { label: 'Pending', value: 'pending', count: data.kpis.pending },
    { label: 'Contacted', value: 'contacted', count: data.kpis.contacted_count },
    { label: 'Follow-up', value: 'follow-up', count: data.kpis.follow_up },
    {
      label: 'Appointments',
      value: 'appointment-scheduled',
      count: data.kpis.appointment_scheduled_count,
    },
    { label: 'Test drive', value: 'test-drive', count: data.kpis.test_drive },
    { label: 'Quotation', value: 'quotation', count: data.kpis.quotation },
    { label: 'Booking', value: 'booking', count: data.kpis.booking },
    { label: 'Lost', value: 'lost', count: data.kpis.lost_count },
  ];
  const salesConsultantTabs: Array<{ label: string; value: LeadStatusFilter; count: number }> = [
    { label: 'All', value: 'all', count: data.kpis.total },
    { label: 'New', value: 'sales-new', count: data.kpis.sales_new_today },
    { label: 'Pending', value: 'sales-pending', count: data.kpis.sales_pending },
    { label: 'Contacted', value: 'sales-contacted', count: data.kpis.sales_contacted },
    { label: 'Follow-up', value: 'follow-up', count: data.kpis.follow_up },
    {
      label: 'Appointments',
      value: 'appointment-scheduled',
      count: data.kpis.appointment_scheduled_count,
    },
    { label: 'Test drive', value: 'test-drive', count: data.kpis.test_drive },
    { label: 'Quotation', value: 'quotation', count: data.kpis.quotation },
    { label: 'Booking', value: 'booking', count: data.kpis.booking },
    { label: 'Lost', value: 'lost', count: data.kpis.lost_count },
  ];
  // Intake and sales use different working queues. A Telecaller owns a lead
  // from New through qualification; it becomes a Sales lead only after the
  // qualified handoff. Pending remains a derived work-state, never a lifecycle
  // update, so a freshly added lead stays in New for the rest of the day.
  const telecallerTabs: Array<{ label: string; value: LeadStatusFilter; count: number }> = [
    { label: 'All', value: 'all', count: data.kpis.total },
    // New is today's intake queue, on the Asia/Kolkata calendar day the lead was
    // created. Uncontacted enquiries from any earlier day are the separate
    // Pending queue, not hidden behind a lifecycle-only New tab.
    { label: 'New', value: 'new-today', count: data.kpis.new_today },
    { label: 'Pending', value: 'pending', count: data.kpis.pending },
    { label: 'Contacted', value: 'contacted', count: data.kpis.contacted_count },
    { label: 'Follow-up', value: 'follow-up', count: data.kpis.follow_up },
    {
      label: 'Transferred to sales',
      value: 'transferred-to-sales',
      count: data.kpis.transferred_to_sales_count,
    },
    { label: 'Lost', value: 'lost', count: data.kpis.lost_count },
  ];
  const roleTabs =
    role === 'sales-consultant'
      ? salesConsultantTabs
      : role === 'telecaller'
        ? telecallerTabs
        : generalTabs;
  // A summary tile can filter to a queue the strip has no permanent tab for
  // (SLA risk, Hot). While that filter is on it gets a tab, so the strip never
  // reads as unfiltered while the table is.
  const transientTab = transientLeadTabs(data.kpis).find(
    (tab) => tab.value === query.status && !roleTabs.some((roleTab) => roleTab.value === tab.value),
  );
  const tabs = transientTab ? [...roleTabs, transientTab] : roleTabs;
  const starredCount = data.kpis.starred_count;

  return (
    <div className="flex h-10 border-b">
      <div
        role="tablist"
        aria-label="Lead quick views"
        className="flex min-w-0 flex-1 gap-2 overflow-x-auto"
      >
        {tabs.map((tab) => {
          const active = personalView === 'all' && query.status === tab.value;
          return (
            <button
              key={tab.value}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => onStatusChange(tab.value)}
              style={active ? { boxShadow: 'inset 0 -2px 0 #2563eb' } : undefined}
              className={`relative flex h-full shrink-0 items-center gap-1.5 px-3 text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-inset ${
                active ? 'text-blue-700' : 'text-heading-soft hover:text-blue-700'
              }`}
            >
              <span>{tab.label}</span>
              <span
                className={`grid min-w-5 place-items-center rounded px-1 py-0.5 text-[10px] leading-none ${
                  active ? 'bg-blue-50 text-blue-700' : 'bg-slate-100 text-slate-600'
                }`}
              >
                {tab.count}
              </span>
            </button>
          );
        })}
        {(
          [
            { label: 'Starred', value: 'starred' as const, count: starredCount, icon: Star },
          ] as const
        ).map((tab) => {
          const active = personalView === tab.value;
          const Icon = tab.icon;
          return (
            <button
              key={tab.value}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => onPersonalViewChange(tab.value)}
              style={active ? { boxShadow: 'inset 0 -2px 0 #2563eb' } : undefined}
              className={`relative flex h-full shrink-0 items-center gap-1.5 px-3 text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-inset ${
                active ? 'text-blue-700' : 'text-heading-soft hover:text-blue-700'
              }`}
            >
              <Icon className={`size-3.5 ${active ? 'fill-current' : ''}`} />
              <span>{tab.label}</span>
              <span
                className={`grid min-w-5 place-items-center rounded px-1 py-0.5 text-[10px] leading-none ${
                  active ? 'bg-blue-50 text-blue-700' : 'bg-slate-100 text-slate-600'
                }`}
              >
                {tab.count}
              </span>
            </button>
          );
        })}
      </div>
      {typeof summaryOpen === 'boolean' && onSummaryToggle ? (
        <SummaryToggle
          open={summaryOpen}
          onToggle={onSummaryToggle}
          controls="my-leads-summary-kpis"
          label="lead summary"
        />
      ) : null}
    </div>
  );
}

/**
 * The generic "check the permitted branch and required fields" text hid every
 * real reason, including ones the user cannot act on by editing the form. The
 * server's own codes are mapped where they mean something specific, and the
 * fallback keeps the original wording for anything unrecognised.
 */
function leadCreateMessage(error: unknown) {
  const code =
    typeof error === 'object' && error !== null
      ? ((error as { message?: string }).message ?? '')
      : '';
  const known: Record<string, string> = {
    SALES_CONSULTANT_TEAM_REQUIRED:
      'You are not a member of a team in this branch, and a lead assigned to you must belong to one. Ask your manager to add you to a sales team, then try again.',
    ASSIGNED_LEAD_REQUIRES_TEAM:
      'A lead assigned to you must belong to a team. Ask your manager to add you to a sales team, then try again.',
    LEAD_ASSIGNEE_NOT_IN_TEAM: 'You are not an active member of the selected team.',
    LEAD_TEAM_NOT_IN_BRANCH: 'That team does not belong to the selected branch.',
    NO_ELIGIBLE_FRESH_ASSIGNEE: 'No one on that team can currently receive a new lead.',
    PERMISSION_DENIED: 'You are not allowed to create leads in this branch.',
    SCOPE_DENIED:
      'Your team sits in a branch you do not have access to. Ask your manager to check your branch access.',
    SALES_CONSULTANT_CANNOT_ASSIGN_LEADS:
      'A sales consultant cannot assign leads. Reload the page and try again; if it keeps happening, report it — the lead you create is meant to be assigned to you automatically.',
    FRESH_ASSIGNMENT_REQUIRES_TELECALLER:
      'A new lead can only be queued to a Telecaller. Ask your manager to check who is eligible on that team.',
    SALES_HANDOFF_REQUIRES_QUALIFIED_LEAD:
      'A lead reaches a sales consultant only after it is qualified and handed over.',
    LEAD_BRANCH_NOT_IN_ORGANIZATION: 'That branch is no longer active.',
    LEAD_FIELD_TOO_LONG:
      'Source detail and campaign are limited to 200 characters, and interested model to 160.',
    INVALID_PHONE: 'Enter a valid phone number of 7 to 15 digits.',
    INVALID_EMAIL: 'Enter a valid email address, or leave it blank.',
    INVALID_CUSTOMER_NAME: 'Customer name must be between 2 and 160 characters.',
    INVALID_LEAD_SOURCE: 'Choose a valid source.',
  };
  return (
    known[code] ??
    'The lead could not be created. Check the permitted branch and required fields, then try again.'
  );
}

/**
 * Marks a field the form will not submit without. Optional fields already say
 * so in words, so the asterisk is the only marker that has to carry meaning on
 * its own -- `aria-hidden` on the glyph plus the label text keeps it from being
 * read out as punctuation, and the title gives sighted users the same wording.
 */
function RequiredMark() {
  return (
    <span className="text-destructive" title="Required">
      <span aria-hidden="true">*</span>
      <span className="sr-only">(required)</span>
    </span>
  );
}

function LeadCreateDialog({
  organizationId,
  open,
  onOpenChange,
  onCreated,
}: {
  organizationId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: () => void;
}) {
  const workspaceSession = useWorkspaceSession();
  const queryScope = workspaceQueryScope(workspaceSession);
  const options = useQuery({
    queryKey: ['lead-create-options', ...queryScope, organizationId],
    queryFn: ({ signal }) => fetchLeadCreateOptions(signal),
    enabled: open,
  });
  const [branchId, setBranchId] = useState('');
  const [teamId, setTeamId] = useState('none');
  const { sources_off: sourcesOff } = useCrmLists();
  const [source, setSource] = useState<(typeof leadSources)[number]>('Manual');
  const [interestedModel, setInterestedModel] = useState('');
  const [modelMissing, setModelMissing] = useState(false);

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      setInterestedModel('');
      setModelMissing(false);
    }
    onOpenChange(nextOpen);
  };

  const mutation = useMutation({
    mutationFn: createLead,
    onSuccess: () => {
      setInterestedModel('');
      onOpenChange(false);
      onCreated();
    },
  });
  const selectedBranchId = branchId || options.data?.branches[0]?.id || '';
  const teams = options.data?.teams.filter((team) => team.branch_id === selectedBranchId) ?? [];
  const showBranchPicker = (options.data?.branches.length ?? 0) > 1;

  // A consultant does not choose a team: they belong to exactly one active
  // sales team, and `create_lead` now resolves it from that membership. The
  // picker offered a choice that was never theirs and defaulted to "No team
  // yet", which quietly created teamless leads. OWN_RECORDS is the same
  // condition the server uses to decide the creator owns what they created.
  const derivesOwnTeam = workspaceSession?.dataScope === 'OWN_RECORDS';
  const showTeamPicker = teams.length > 0 && !derivesOwnTeam;

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Add lead</DialogTitle>
          <DialogDescription>
            A lead is a single enquiry. Existing customers are never automatically merged from a
            phone or email match.
          </DialogDescription>
        </DialogHeader>
        <form
          className="mt-4 grid gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (!interestedModel.trim()) {
              setModelMissing(true);
              return;
            }
            const form = new FormData(event.currentTarget);
            mutation.mutate({
              organizationId,
              branchId: selectedBranchId,
              teamId: derivesOwnTeam || teamId === 'none' ? null : teamId,
              source,
              customerName: String(form.get('customerName') ?? ''),
              phone: String(form.get('phone') ?? ''),
              email: String(form.get('email') ?? ''),
              sourceDetail: String(form.get('sourceDetail') ?? ''),
              campaign: String(form.get('campaign') ?? ''),
              interestedModel: interestedModel.trim(),
            });
          }}
        >
          <label className="grid gap-1.5 text-sm font-medium">
            <span>
              Customer name <RequiredMark />
            </span>
            <Input name="customerName" required minLength={2} maxLength={160} autoComplete="name" />
          </label>
          <label className="grid gap-1.5 text-sm font-medium">
            <span>
              Phone <RequiredMark />
            </span>
            <Input
              name="phone"
              required
              inputMode="tel"
              minLength={7}
              maxLength={24}
              autoComplete="tel"
            />
          </label>
          <label className="grid gap-1.5 text-sm font-medium">
            <span>
              Email <span className="font-normal text-muted-foreground">(optional)</span>
            </span>
            <Input name="email" type="email" maxLength={320} autoComplete="email" />
          </label>
          <div className="grid gap-1.5 text-sm font-medium">
            <span>
              Source <RequiredMark />
            </span>
            <Select
              value={source}
              onValueChange={(value) => setSource(value as (typeof leadSources)[number])}
            >
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {manualEntrySources
                  .filter((item) => !sourcesOff.includes(item))
                  .map((item) => (
                    <SelectItem key={item} value={item}>
                      {item}
                    </SelectItem>
                  ))}
              </SelectContent>
            </Select>
          </div>
          {showBranchPicker ? (
            <div className="grid gap-1.5 text-sm font-medium">
              <span>
                Branch <RequiredMark />
              </span>
              <Select
                value={selectedBranchId}
                onValueChange={(value) => {
                  setBranchId(value);
                  setTeamId('none');
                }}
                disabled={options.isPending || !options.data?.branches.length}
              >
                <SelectTrigger>
                  <SelectValue
                    placeholder={options.isPending ? 'Loading branches…' : 'Select branch'}
                  />
                </SelectTrigger>
                <SelectContent>
                  {options.data?.branches.map((branch) => (
                    <SelectItem key={branch.id} value={branch.id}>
                      {branch.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          ) : null}
          {showTeamPicker ? (
            <div className="grid gap-1.5 text-sm font-medium">
              <span>
                Team <span className="font-normal text-muted-foreground">(optional)</span>
              </span>
              <Select value={teamId} onValueChange={setTeamId} disabled={!selectedBranchId}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="none">No team yet</SelectItem>
                  {teams.map((team) => (
                    <SelectItem key={team.id} value={team.id}>
                      {team.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          ) : null}
          <div className="grid gap-1.5 text-sm font-medium">
            <span>
              Interested model <RequiredMark />
            </span>
            <InterestedModelPicker
              value={interestedModel}
              onValueChange={(value) => {
                setInterestedModel(value);
                if (value) setModelMissing(false);
              }}
              branchId={selectedBranchId || null}
              enabled={open}
            />
            <input type="hidden" name="interestedModel" value={interestedModel} />
            {modelMissing ? (
              <p className="text-sm font-normal text-destructive">
                Choose the model the customer is interested in.
              </p>
            ) : null}
          </div>
          <label className="grid gap-1.5 text-sm font-medium">
            <span>
              Source detail <span className="font-normal text-muted-foreground">(optional)</span>
            </span>
            <Input name="sourceDetail" maxLength={200} />
          </label>
          <label className="grid gap-1.5 text-sm font-medium">
            <span>
              Campaign <span className="font-normal text-muted-foreground">(optional)</span>
            </span>
            <Input name="campaign" maxLength={200} />
          </label>
          {options.isError && (
            <p className="text-sm text-destructive">
              Branch options could not be loaded for your current scope.
            </p>
          )}
          {mutation.isError && (
            <p className="text-sm text-destructive">{leadCreateMessage(mutation.error)}</p>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={!selectedBranchId || mutation.isPending}>
              {mutation.isPending ? 'Creating…' : 'Create lead'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function LeadAssignmentDialog({
  lead,
  open,
  onOpenChange,
  onAssigned,
}: {
  lead: LeadRecord | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onAssigned: () => void;
}) {
  const workspaceSession = useWorkspaceSession();
  const queryScope = workspaceQueryScope(workspaceSession);
  const [userSearch, setUserSearch] = useState('');
  const debouncedUserSearch = useDebouncedValue(userSearch, 300);
  const users = useQuery({
    queryKey: ['lead-assignment-candidates', ...queryScope, lead?.id, debouncedUserSearch],
    retry: retryRpcRead,
    queryFn: ({ signal }) => fetchAssignableUsers(lead?.id ?? '', debouncedUserSearch, signal),
    enabled: open && Boolean(lead),
    placeholderData: keepPreviousData,
  });
  const [userId, setUserId] = useState(() => lead?.assigned_user_id ?? '');
  const [reason, setReason] = useState('');
  const stage = lead?.lifecycle_status;
  // A lead already with Sales moves to another consultant, not back to intake.
  const withSales =
    stage === 'Transferred to Sales' ||
    (stage === 'Appointment Scheduled' && Boolean(lead?.assigned_consultant_name));
  const toSales = stage === 'Qualified' || withSales;
  const mutation = useMutation({
    mutationFn: assignLead,
    onSuccess: ({ sentTo }) => {
      if (sentTo) toast.add(approvalSentToast(sentTo));
      onOpenChange(false);
      onAssigned();
    },
  });
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {withSales
              ? 'Move to another Sales Consultant'
              : toSales
                ? 'Hand over to Sales Consultant'
                : 'Assign lead to Telecaller'}
          </DialogTitle>
          <DialogDescription>
            {lead
              ? withSales
                ? `${lead.customer_name} · The lead keeps its stage and history.`
                : toSales
                  ? `${lead.customer_name} · Qualified leads are transferred automatically when handed to Sales.`
                  : `${lead.customer_name} · New intake is assigned to a Telecaller.`
              : 'Choose an eligible team member.'}
          </DialogDescription>
        </DialogHeader>
        <form
          className="mt-4 grid gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (!lead) return;
            mutation.mutate({
              leadId: lead.id,
              userId,
              assignmentKind: toSales ? 'QUALIFIED' : 'FRESH',
              reason,
            });
          }}
        >
          <div className="grid gap-1.5 text-sm font-medium">
            {toSales ? 'Sales Consultant' : 'Telecaller'}
            <div className="relative">
              <Search className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={userSearch}
                onChange={(event) => setUserSearch(event.target.value)}
                className="pl-9"
                placeholder={toSales ? 'Search Sales Consultant' : 'Search Telecaller'}
                maxLength={160}
              />
            </div>
            <Select value={userId} onValueChange={setUserId} disabled={users.isPending}>
              <SelectTrigger>
                <SelectValue
                  placeholder={users.isPending ? 'Loading users…' : 'Select team member'}
                />
              </SelectTrigger>
              <SelectContent>
                {users.data?.map((user) => (
                  <SelectItem key={user.id} value={user.id}>
                    {user.full_name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <label className="grid gap-1.5 text-sm font-medium">
            Reason{' '}
            {lead?.assigned_user_id && (
              <span className="font-normal text-muted-foreground">(required for reassignment)</span>
            )}
            <Input
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              maxLength={500}
              required={Boolean(lead?.assigned_user_id)}
            />
          </label>
          {users.isError && (
            <p className="text-sm text-destructive">
              Eligible users could not be loaded for your current scope.
            </p>
          )}
          {mutation.isError && (
            <p className="text-sm text-destructive">
              {platformErrorText(
                mutation.error,
                approvalRequestErrors,
                'This lead could not be assigned. The selected user must be active, eligible for this team, and match the required handoff role.',
              )}
            </p>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button
              type="submit"
              disabled={
                !userId || mutation.isPending || (withSales && userId === lead?.assigned_user_id)
              }
            >
              {mutation.isPending
                ? 'Saving…'
                : withSales
                  ? 'Move lead'
                  : toSales
                    ? 'Hand over to Sales'
                    : 'Assign to Telecaller'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/**
 * The lead row knows a follow-up is due (`next_followup_at`) but not which row
 * it is, and completing or cancelling one needs its id and version for the
 * optimistic-concurrency token. Fetch it by lead id -- the same search the
 * "Open follow-ups" link uses -- and keep OPEN/OVERDUE, the two states that
 * still block the ladder.
 */
function PendingFollowupDialog({
  request,
  onOpenChange,
  onResolved,
}: {
  request: PendingFollowupRequest | null;
  onOpenChange: (open: boolean) => void;
  onResolved: (resume: () => void) => void;
}) {
  const [action, setAction] = useState<'complete' | 'cancel' | 'reschedule' | null>(null);
  const lead = request?.lead ?? null;
  const followup = useQuery({
    queryKey: ['lead-open-followup', lead?.id],
    enabled: Boolean(lead?.id),
    staleTime: 0,
    queryFn: ({ signal }) => fetchLeadOpenFollowup(lead!.id, signal),
  });
  const record = followup.data ?? null;
  // The resume runs only after the follow-up is actually resolved, so a lead
  // that still owes one never slips past the ladder into Sales.
  const resume = request?.resume;
  return (
    <>
      <Dialog open={Boolean(request) && !action} onOpenChange={onOpenChange}>
        {/* Wide enough for the three resolutions on one row. */}
        <DialogContent className="max-w-xl">
          <DialogHeader>
            <DialogTitle>Follow-up still pending</DialogTitle>
            <DialogDescription>
              {lead?.customer_name} has a scheduled follow-up. Complete or cancel it to continue
              with {request?.actionLabel}, or reschedule it to a new time.
            </DialogDescription>
          </DialogHeader>
          {followup.isPending ? (
            <div
              className="flex items-start gap-3 rounded-lg border bg-muted/30 p-3"
              aria-busy="true"
              aria-label="Loading follow-up"
            >
              <Skeleton className="mt-0.5 size-4 shrink-0 rounded" />
              <div className="flex min-w-0 flex-1 flex-col gap-2">
                <Skeleton className="h-4 w-2/5" />
                <Skeleton className="h-3.5 w-3/5" />
              </div>
              <Skeleton className="h-5 w-14 rounded-full" />
            </div>
          ) : record ? (
            <div className="flex items-start gap-3 rounded-lg border bg-muted/30 p-3 text-sm">
              <CalendarDays className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
              <div className="min-w-0 flex-1">
                <p className="font-medium">{record.reason}</p>
                <p className="text-muted-foreground">
                  Due {formatCompactDate(record.due_at)} · {record.assigned_user_name}
                </p>
              </div>
              <Badge variant={record.display_status === 'OVERDUE' ? 'destructive' : 'warning'}>
                {record.display_status === 'OVERDUE' ? 'Overdue' : 'Open'}
              </Badge>
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">
              {followup.isError
                ? 'The scheduled follow-up could not be loaded. Open Follow-ups to resolve it.'
                : 'No open follow-up is visible in your scope. Ask its owner to complete or cancel it.'}
            </p>
          )}
          {/* The header's close control dismisses; the footer holds the ways to resolve it. */}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={!record}
              onClick={() => setAction('cancel')}
            >
              Cancel follow-up
            </Button>
            <Button
              type="button"
              variant="outline"
              disabled={!record}
              onClick={() => setAction('reschedule')}
            >
              <CalendarDays className="size-4" aria-hidden />
              Reschedule
            </Button>
            <Button type="button" disabled={!record} onClick={() => setAction('complete')}>
              Complete follow-up
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {record && action === 'complete' && (
        <FollowupCompleteDialog
          key={`lead-followup-complete-${record.id}-${record.version}`}
          record={record}
          open
          onOpenChange={(open) => {
            if (!open) setAction(null);
          }}
          onCompleted={(outcome) => {
            setAction(null);
            onResolved(() => {
              if (outcome !== 'TRANSFER_TO_SALES') resume?.();
            });
          }}
        />
      )}
      {record && action === 'reschedule' && (
        <WorkEditDialog
          key={`lead-followup-reschedule-${record.id}-${record.version}`}
          kind="followups"
          record={record}
          open
          onOpenChange={(open) => {
            if (!open) setAction(null);
          }}
          onUpdated={() => {
            setAction(null);
            // The same follow-up moves to a new time and stays open, so the blocked
            // action does not run: there is still one follow-up owed on this lead.
            onResolved(() => undefined);
          }}
        />
      )}
      {record && action === 'cancel' && (
        <WorkActionDialog
          key={`lead-followup-cancel-${record.id}-${record.version}`}
          kind="followups"
          action="cancel"
          record={record}
          open
          onOpenChange={(open) => {
            if (!open) setAction(null);
          }}
          onCompleted={() => {
            setAction(null);
            onResolved(() => resume?.());
          }}
        />
      )}
    </>
  );
}

/**
 * A lost lead is closed, a transferred one already belongs to Sales, and a lead
 * with no customer_id has nothing for the consultant to open: Customer 360, the
 * vehicle history and the earlier purchases all hang off the customer UUID.
 * The match/create decision belongs to the telecaller who spoke to them.
 */
function canHandOffToSales(lead: LeadRecord) {
  return (
    lead.lifecycle_status !== 'Lost' &&
    lead.lifecycle_status !== 'Transferred to Sales' &&
    !lead.next_followup_at &&
    Boolean(lead.customer_id)
  );
}

function salesHandoffBlockedReason(lead: LeadRecord) {
  if (lead.lifecycle_status === 'Lost') return 'A lost lead cannot be transferred';
  if (lead.lifecycle_status === 'Transferred to Sales') return 'Already transferred to Sales';
  if (lead.next_followup_at)
    return 'Complete or cancel the open follow-up before transferring this lead to Sales';
  if (!lead.customer_id)
    return 'Assign to customer to transfer — Link or create the customer first, then transfer to Sales';
  return 'Already transferred to Sales';
}

function salesHandoffErrorMessage(error: unknown) {
  const message = error instanceof Error ? error.message : String(error ?? '');
  if (message.includes('LEAD_CUSTOMER_REQUIRED'))
    return 'Link or create this lead\u2019s customer before transferring it to Sales. Sales works the customer record, not the enquiry.';
  if (message.includes('TRANSFER_REASON_REQUIRED'))
    return 'Enter why this lead is ready for Sales before transferring it.';
  if (message.includes('NO_ELIGIBLE_SALES_CONSULTANT'))
    return 'This team has no Sales Consultant marked eligible for qualified leads. Ask your Team Manager to enable one, then try again.';
  if (message.includes('SALES_CONSULTANT_NOT_ELIGIBLE'))
    return 'That Sales Consultant is no longer eligible for this team. Refresh the list and choose another.';
  if (message.includes('LEAD_ALREADY_WITH_SALES'))
    return 'This lead has already been transferred to Sales.';
  if (message.includes('LOST_LEAD_CANNOT_TRANSFER'))
    return 'A lost lead cannot be transferred. Reopen it first.';
  if (message.includes('LEAD_TEAM_REQUIRED'))
    return 'This lead is not in a team yet, so there is nobody to hand it to. Ask your manager to place it in a team.';
  if (message.includes('PERMISSION_DENIED') || message.includes('SCOPE_DENIED'))
    return 'You can only transfer leads you own. Refresh the list and try again.';
  if (message.includes('ASSIGNMENT_RPC_REQUIRED'))
    return 'The database blocked the Sales Consultant assignment. Refresh and try again; if it continues, contact your administrator.';
  if (message.includes('TELECALLER_LIFECYCLE_FORBIDDEN'))
    return 'The database blocked the automatic sales-handoff stage. Refresh and try again; if it continues, contact your administrator.';
  return 'This lead was not transferred. Nothing was changed. Refresh and try again.';
}

/**
 * Where an interested intake lead leaves the Telecaller and enters Sales.
 * Qualification and assignment happen together, so the lead is never left
 * qualified with nobody working it.
 */
function SalesHandoffDialog({
  lead,
  open,
  onOpenChange,
  onTransferred,
}: {
  lead: LeadRecord | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onTransferred: () => void;
}) {
  const workspaceSession = useWorkspaceSession();
  const queryScope = workspaceQueryScope(workspaceSession);
  const [search, setSearch] = useState('');
  const [selection, setSelection] = useState<string>(AUTO_SALES_HANDOFF);
  const [reason, setReason] = useState('');
  const debouncedSearch = useDebouncedValue(search, 300);
  const candidates = useQuery({
    queryKey: ['sales-handoff-candidates', ...queryScope, lead?.id, debouncedSearch],
    queryFn: ({ signal }) => fetchSalesHandoffCandidates(lead?.id ?? '', debouncedSearch, signal),
    enabled: open && Boolean(lead),
    placeholderData: keepPreviousData,
    retry: retryRpcRead,
  });
  const consultants: SalesHandoffCandidate[] = candidates.data ?? [];
  const mutation = useMutation({
    meta: { toast: false },
    mutationFn: transferLeadToSales,
    onSuccess: (result) => {
      const owner = consultants.find(
        (consultant) => consultant.user_id === result.assigned_user_id,
      );
      onOpenChange(false);
      toast.add({
        type: 'success',
        title: 'Lead transferred to Sales',
        description: owner
          ? `${owner.full_name} now owns this lead${isAutomaticAssignmentMode(result.method) ? ` (${assignmentModeDescription(result.method)}).` : '.'}`
          : 'The lead is now with Sales.',
      });
      onTransferred();
    },
    onError: (error) => {
      toast.add({
        type: 'error',
        priority: 'high',
        title: 'Lead was not transferred',
        description: salesHandoffErrorMessage(error),
      });
    },
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Transfer to Sales</DialogTitle>
          <DialogDescription>
            {lead
              ? `${lead.customer_name} is qualified and handed to a Sales Consultant in the same team.`
              : 'Choose the Sales Consultant who takes this lead.'}
          </DialogDescription>
        </DialogHeader>
        <form
          className="mt-4 grid gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (!lead || candidates.isPending || candidates.isError || candidates.isPlaceholderData)
              return;
            mutation.mutate({
              leadId: lead.id,
              userId: selection === AUTO_SALES_HANDOFF ? null : selection,
              reason,
            });
          }}
        >
          <SalesConsultantSelector
            consultants={consultants}
            value={selection}
            onValueChange={setSelection}
            search={search}
            onSearchChange={setSearch}
            loading={candidates.isPending || candidates.isPlaceholderData}
            failed={candidates.isError}
            disabled={mutation.isPending}
          />
          <label className="grid gap-1.5 text-sm font-medium">
            <span>
              Reason <RequiredMark />
            </span>
            <Input
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              required
              minLength={1}
              maxLength={500}
              placeholder="Why this lead is ready for Sales"
            />
          </label>
          <RefreshFailedNotice
            show={candidates.isError}
            description="The Sales Consultant list could not be loaded. Retry before transferring this lead."
            onRetry={() => void candidates.refetch()}
            retrying={candidates.isFetching}
          />
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button
              type="submit"
              disabled={
                mutation.isPending ||
                candidates.isPending ||
                candidates.isError ||
                candidates.isPlaceholderData ||
                !reason.trim() ||
                (selection === AUTO_SALES_HANDOFF && !candidates.isPending && !consultants.length)
              }
            >
              {mutation.isPending ? 'Transferring…' : 'Transfer to Sales'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function salesHandoffCancellationErrorMessage(error: unknown) {
  const message =
    error instanceof Error
      ? error.message
      : String((error as { message?: string } | null)?.message ?? '');
  if (approvalRequestErrors[message]) return approvalRequestErrors[message];
  if (message.includes('HANDOFF_CANCELLATION_REASON_REQUIRED'))
    return 'Enter why this lead should return to the Telecaller queue.';
  if (message.includes('HANDOFF_NOT_CANCELLABLE'))
    return 'Only a lead that is currently transferred to Sales can be returned.';
  if (message.includes('HANDOFF_ORIGINAL_TELECALLER_REQUIRED'))
    return 'Only the Telecaller who transferred this lead can return it.';
  if (message.includes('SALES_CONSULTANT_UNCHANGED'))
    return 'The lead is already with that Sales Consultant. Choose someone else.';
  if (message.includes('SALES_CONSULTANT_NOT_ELIGIBLE'))
    return 'That Sales Consultant cannot take leads in this team right now. Choose someone else.';
  if (message.includes('PERMISSION_DENIED') || message.includes('SCOPE_DENIED'))
    return 'You do not have access to return this lead. Refresh and try again.';
  return 'The transfer could not be cancelled. Nothing was changed. Refresh and try again.';
}

/** A transfer reversal is a new auditable handoff event, never a history edit. */
const RETURN_TO_TELECALLER = 'return-to-me';

/**
 * Cancelling a transfer names who takes the lead next: another Sales
 * Consultant (the lead moves straight across and keeps its stage) or the
 * telecaller themselves (it returns to their Contacted queue). One press does
 * the whole move and closes.
 */
function SalesHandoffCancellationDialog({
  lead,
  open,
  onOpenChange,
  onCancelled,
}: {
  lead: LeadRecord | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCancelled: () => void;
}) {
  const workspaceSession = useWorkspaceSession();
  const queryScope = workspaceQueryScope(workspaceSession);
  const [reason, setReason] = useState('');
  const [nextOwner, setNextOwner] = useState('');
  const [search, setSearch] = useState('');
  const debouncedSearch = useDebouncedValue(search, 300);
  const currentConsultant = lead?.assigned_consultant_name ?? 'the Sales Consultant';
  const candidates = useQuery({
    queryKey: ['sales-handoff-candidates', ...queryScope, lead?.id, debouncedSearch],
    queryFn: ({ signal }) => fetchSalesHandoffCandidates(lead?.id ?? '', debouncedSearch, signal),
    enabled: open && Boolean(lead),
    placeholderData: keepPreviousData,
    retry: retryRpcRead,
  });
  const options = useMemo<SearchSelectOption[]>(
    () => [
      {
        value: RETURN_TO_TELECALLER,
        label: 'Return to me',
        description: 'Back to your Contacted queue',
      },
      ...(candidates.data ?? [])
        .filter((consultant) => consultant.user_id !== lead?.assigned_user_id)
        .map((consultant) => ({
          value: consultant.user_id,
          label: consultant.full_name,
          description: `${consultant.open_leads} open${consultant.hot_leads ? ` · ${consultant.hot_leads} hot` : ''}`,
        })),
    ],
    [candidates.data, lead?.assigned_user_id],
  );
  const mutation = useMutation({
    meta: { toast: false },
    mutationFn: async (input: { leadId: string; owner: string; reason: string }) => {
      if (input.owner === RETURN_TO_TELECALLER) {
        const { sentTo } = await cancelSalesHandoff({
          leadId: input.leadId,
          reason: input.reason,
        });
        return { sentTo, movedTo: null };
      }
      const { sentTo } = await reassignSalesHandoff({
        leadId: input.leadId,
        userId: input.owner,
        reason: input.reason,
      });
      return {
        sentTo,
        movedTo: options.find((option) => option.value === input.owner)?.label ?? null,
      };
    },
    onSuccess: ({ sentTo, movedTo }) => {
      onOpenChange(false);
      if (sentTo) {
        toast.add(approvalSentToast(sentTo));
        onCancelled();
        return;
      }
      toast.add({
        type: 'success',
        title: 'Transfer cancelled',
        description: movedTo
          ? `The lead moved from ${currentConsultant} to ${movedTo}. Its stage and history stay as they were.`
          : 'The lead is back with you as Contacted and is no longer in the Sales queue.',
      });
      onCancelled();
    },
    onError: (error) => {
      toast.add({
        type: 'error',
        priority: 'high',
        title: 'Transfer was not cancelled',
        description: salesHandoffCancellationErrorMessage(error),
      });
    },
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Cancel transfer to {currentConsultant}?</DialogTitle>
          <DialogDescription>
            Choose who takes {lead?.customer_name ?? 'this lead'} next. Its follow-ups go with it,
            and its visits, test drives, quotations and bookings stay on the lead&rsquo;s timeline.
          </DialogDescription>
        </DialogHeader>
        <form
          className="mt-4 grid gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (!lead || !nextOwner) return;
            mutation.mutate({ leadId: lead.id, owner: nextOwner, reason });
          }}
        >
          <div className="grid gap-1.5 text-sm font-medium">
            <span>
              Assign to <RequiredMark />
            </span>
            <SearchSelect
              value={nextOwner}
              onValueChange={setNextOwner}
              options={options}
              search={search}
              onSearchChange={setSearch}
              isPending={candidates.isPending}
              isFetching={candidates.isFetching}
              isError={candidates.isError}
              disabled={mutation.isPending}
              placeholder="Choose a Sales Consultant"
              searchPlaceholder="Search Sales Consultant"
              emptyMessage="No other eligible Sales Consultant in this team."
              aria-label="Assign to"
            />
          </div>
          <label className="grid gap-1.5 text-sm font-medium">
            <span>
              Reason <RequiredMark />
            </span>
            <Textarea
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              required
              minLength={1}
              maxLength={500}
              placeholder={`Why is this lead leaving ${currentConsultant}?`}
            />
          </label>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Keep transfer
            </Button>
            <Button
              type="submit"
              variant="destructive"
              disabled={mutation.isPending || !reason.trim() || !nextOwner}
            >
              {mutation.isPending ? 'Cancelling…' : 'Cancel transfer'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function LeadEditDialog({
  lead,
  role,
  preset,
  open,
  onOpenChange,
  onUpdated,
}: {
  lead: LeadRecord | null;
  role: string;
  preset?: LeadEditPreset;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onUpdated: () => Promise<void>;
}) {
  const [lifecycleStatus, setLifecycleStatus] = useState(
    () => preset?.lifecycleStatus ?? lead?.lifecycle_status ?? 'New',
  );
  const [temperature, setTemperature] = useState(
    () => preset?.temperature ?? lead?.temperature ?? 'none',
  );
  const [lostReason, setLostReason] = useState(() => lead?.lost_reason ?? '');
  const [reason, setReason] = useState('');
  const [versionConflict, setVersionConflict] = useState(false);
  const mutation = useMutation({
    mutationFn: updateLead,
    onSuccess: () => {
      onOpenChange(false);
      onUpdated();
    },
    onError: async (error) => {
      // A version conflict must reload this scoped workspace before the user retries.
      if (isLeadVersionConflict(error)) setVersionConflict(true);
      await onUpdated();
    },
  });
  if (!lead) return null;
  const availableLifecycleOptions = lifecycleOptionsForRole(role, lead.lifecycle_status);
  const lifecycleShortcut = preset?.lifecycleStatus;
  const temperatureShortcut = preset?.temperature;
  const lifecycleChanged = lifecycleStatus !== lead.lifecycle_status;
  const temperatureChanged = temperature !== (lead.temperature ?? 'none');
  const hasChanges = lifecycleChanged || temperatureChanged;
  const isLost = lifecycleStatus === 'Lost';

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {lifecycleShortcut
              ? lead.lifecycle_status === 'Lost' && lifecycleShortcut !== 'Lost'
                ? `Reopen lead as ${lifecycleShortcut}`
                : `Mark lead as ${lifecycleShortcut}`
              : temperatureShortcut
                ? `Set lead temperature to ${temperatureShortcut}`
                : 'Update lead'}
          </DialogTitle>
          <DialogDescription>
            {lead.customer_name} · {shortId(lead.id)}. This change is recorded in lead history.
          </DialogDescription>
        </DialogHeader>
        <form
          className="mt-4 grid gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (!hasChanges || !reason.trim()) return;
            const patch: Parameters<typeof updateLead>[0]['patch'] = {};
            if (lifecycleChanged) patch.lifecycle_status = lifecycleStatus;
            if (temperatureChanged && temperature !== 'none')
              patch.temperature = temperature as 'COLD' | 'WARM' | 'HOT';
            if (isLost && (lifecycleChanged || lostReason !== (lead.lost_reason ?? '')))
              patch.lost_reason = lostReason;
            mutation.mutate({
              leadId: lead.id,
              expectedUpdatedAt: lead.updated_at,
              patch,
              reason,
            });
          }}
        >
          {!temperatureShortcut && (
            <div className="grid gap-1.5 text-sm font-medium">
              Lifecycle
              {lifecycleShortcut ? (
                <div className="rounded-md border bg-muted/40 px-3 py-2 text-sm font-normal">
                  {lifecycleStatus}
                </div>
              ) : (
                <Select value={lifecycleStatus} onValueChange={setLifecycleStatus}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {availableLifecycleOptions.map((option) => (
                      <SelectItem
                        key={option}
                        value={option}
                        disabled={role === 'sales-consultant' && option === 'Transferred to Sales'}
                      >
                        {option}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
            </div>
          )}
          {!lifecycleShortcut && (
            <div className="grid gap-1.5 text-sm font-medium">
              Temperature
              {temperatureShortcut ? (
                <div className="rounded-md border bg-muted/40 px-3 py-2 text-sm font-normal">
                  {temperature}
                </div>
              ) : (
                <Select value={temperature} onValueChange={setTemperature}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {lead.temperature === null && <SelectItem value="none">Not set</SelectItem>}
                    {temperatureOptions.map((option) => (
                      <SelectItem key={option} value={option}>
                        {option}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
            </div>
          )}
          {isLost && (
            <div className="grid gap-1.5 text-sm font-medium">
              <label htmlFor="edit-lost-reason">Lost reason</label>
              <ReasonPicker
                id="edit-lost-reason"
                list="LOST_REASONS"
                value={lostReason}
                onChange={setLostReason}
                maxLength={500}
              />
            </div>
          )}
          <label className="grid gap-1.5 text-sm font-medium">
            Change reason <span className="text-destructive">(required)</span>
            <Input
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              required
              maxLength={500}
            />
          </label>
          {(mutation.isError || versionConflict) && (
            <p className="text-sm text-destructive">
              {versionConflict || isLeadVersionConflict(mutation.error)
                ? 'This lead changed elsewhere. The list has been refreshed; close this dialog, reopen the latest lead, then submit again.'
                : (mutation.error as { message?: string } | null)?.message ===
                    'BOOKING_CANCEL_APPROVAL_REQUIRED'
                  ? lostNeedsBookingApproval
                  : 'The lead could not be updated. Check the change reason and permitted lifecycle transition, then try again.'}
            </p>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button
              type="submit"
              disabled={
                versionConflict ||
                !hasChanges ||
                !reason.trim() ||
                (isLost && !lostReason.trim()) ||
                mutation.isPending
              }
            >
              {mutation.isPending
                ? 'Saving…'
                : lifecycleShortcut
                  ? `Mark as ${lifecycleShortcut}`
                  : temperatureShortcut
                    ? `Set ${temperatureShortcut}`
                    : 'Save changes'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function DuplicateLeadDeletionRequestDialog({
  lead,
  open,
  onOpenChange,
}: {
  lead: LeadRecord | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [reason, setReason] = useState('Duplicate lead received for an existing mobile number');
  const mutation = useMutation({
    meta: { toast: false },
    mutationFn: () => {
      if (!lead) throw new Error('LEAD_NOT_READY');
      return requestDuplicateLeadDeletion({ leadId: lead.id, reason: reason.trim() });
    },
    onSuccess: () => {
      toast.add({
        type: 'success',
        title: 'Sent to Team Manager',
        description:
          'The lead remains active until your Team Manager approves the duplicate removal.',
      });
      onOpenChange(false);
    },
    onError: (error) => {
      const message = error instanceof Error ? error.message : '';
      const alreadyPending = message.includes('DUPLICATE_DELETION_ALREADY_PENDING');
      const notEligible = message.includes('LEAD_NOT_ELIGIBLE_FOR_DUPLICATE_DELETION');
      toast.add({
        type: 'error',
        title: alreadyPending
          ? 'Approval is already pending'
          : notEligible
            ? 'This lead cannot be removed as a duplicate'
            : 'Request was not sent',
        description: alreadyPending
          ? 'Your Team Manager can review the existing request in Duplicate Approvals.'
          : notEligible
            ? 'Only a newer same-mobile lead with no contact, follow-up, stage change or other work is eligible.'
            : 'Refresh the lead list and try again.',
      });
    },
  });

  return (
    <Dialog open={open} onOpenChange={(next) => !mutation.isPending && onOpenChange(next)}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Request duplicate lead removal</DialogTitle>
          <DialogDescription>
            {lead
              ? `${lead.customer_name} · ${lead.phone} will stay active until a Team Manager approves. The earlier lead for this mobile number will be retained.`
              : 'Submit this untouched duplicate for Team Manager approval.'}
          </DialogDescription>
        </DialogHeader>
        <div className="rounded-md border bg-muted/30 p-3 text-sm">
          <p className="font-medium">Allowed only before any work starts</p>
          <p className="mt-1 text-xs text-muted-foreground">
            Contact, follow-up, Lost, transfer to sales, appointment, call, task, quotation or
            booking will block deletion.
          </p>
        </div>
        <div className="space-y-2">
          <Label htmlFor="duplicate-lead-reason">Reason</Label>
          <Textarea
            id="duplicate-lead-reason"
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            maxLength={500}
            rows={4}
          />
          <p className="text-right text-xs text-muted-foreground">{reason.length}/500</p>
        </div>
        <DialogFooter>
          <Button
            variant="outline"
            disabled={mutation.isPending}
            onClick={() => onOpenChange(false)}
          >
            Cancel
          </Button>
          <Button
            variant="destructive"
            disabled={mutation.isPending || reason.trim().length < 5}
            onClick={() => mutation.mutate()}
          >
            <Trash2 className="size-4" />
            {mutation.isPending ? 'Sending…' : 'Send for approval'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function LeadTable({
  role,
  data,
  query,
  personalFlags,
  personalView,
  personalFlagsPending,
  savedFilters,
  savedFiltersLoading,
  savedFiltersAvailable,
  onQueryChange,
  onPersonalFlagChange,
  onSaveSavedFilter,
  onRemoveSavedFilter,
  canAssign,
  canUpdate,
  canScheduleFollowups,
  canCreateTasks,
  canScheduleAppointments,
  canScheduleTestDrives,
  canLinkCustomer,
  canTransferToSales,
  canCancelSalesHandoff,
  canRequestDuplicateDeletion,
  focusLeadId,
  onFocusConsumed,
  isFetching,
  onAssign,
  onEdit,
  onTemperatureChange,
  pendingTemperatureLeadId,
  onScheduleFollowup,
  onScheduleAppointment,
  onMatchCustomer,
  onSalesContact,
  onIntakeContact,
  canProviderCall,
  onProviderCall,
  canProviderWhatsApp,
  onProviderWhatsApp,
  pendingWhatsAppLeadId,
  onTransferToSales,
  onCancelSalesHandoff,
  onRequestDuplicateDeletion,
  canAskReview,
  onAskReview,
  canAskValuation,
  onAskValuation,
  onPendingFollowup,
}: {
  role: string;
  data: LeadWorkspaceResult;
  query: LeadQuery;
  personalFlags: PersonalLeadFlags;
  personalView: PersonalLeadView;
  personalFlagsPending: boolean;
  savedFilters: SavedLeadFilter[];
  savedFiltersLoading: boolean;
  savedFiltersAvailable: boolean;
  onQueryChange: (next: Partial<LeadQuery>) => void;
  onPersonalFlagChange: (leadId: string, flag: PersonalLeadToggle, active: boolean) => void;
  onSaveSavedFilter: (name: string, filters: SavedLeadFilterValues) => Promise<void>;
  onRemoveSavedFilter: (id: string) => Promise<void>;
  canAssign: boolean;
  canUpdate: boolean;
  canScheduleFollowups: boolean;
  canCreateTasks: boolean;
  canScheduleAppointments: boolean;
  canScheduleTestDrives: boolean;
  canLinkCustomer: boolean;
  canTransferToSales: boolean;
  canCancelSalesHandoff: boolean;
  canRequestDuplicateDeletion: boolean;
  focusLeadId: string | null;
  onFocusConsumed: () => void;
  isFetching: boolean;
  onAssign: (lead: LeadRecord) => void;
  onEdit: (lead: LeadRecord, preset?: LeadEditPreset) => void;
  // One press: the badge changes at once and the server write follows.
  onTemperatureChange: (lead: LeadRecord, temperature: (typeof temperatureOptions)[number]) => void;
  pendingTemperatureLeadId: string | null;
  onScheduleFollowup: (lead: LeadRecord, reason: string) => void;
  onScheduleAppointment: (lead: LeadRecord, type: AppointmentType) => void;
  onMatchCustomer: (lead: LeadRecord) => void;
  onSalesContact: (lead: LeadRecord, channel: 'CALL' | 'WHATSAPP') => void;
  onIntakeContact: (lead: LeadRecord, channel: 'CALL' | 'WHATSAPP') => void;
  canProviderCall: boolean;
  onProviderCall: (lead: LeadRecord) => void;
  canProviderWhatsApp: boolean;
  onProviderWhatsApp: (lead: LeadRecord, channel: LeadWhatsAppChannel) => void;
  pendingWhatsAppLeadId: string | null;
  onTransferToSales: (lead: LeadRecord) => void;
  onCancelSalesHandoff: (lead: LeadRecord) => void;
  onRequestDuplicateDeletion: (lead: LeadRecord) => void;
  canAskReview: boolean;
  onAskReview: (lead: LeadRecord) => void;
  canAskValuation: boolean;
  onAskValuation: (lead: LeadRecord) => void;
  onPendingFollowup: (request: PendingFollowupRequest) => void;
}) {
  const isManagerView = [
    'team-manager',
    'showroom-manager',
    'gm-sales',
    'client-admin',
    'system-administrator',
    'business-owner',
  ].includes(role);
  const currentUserId = useWorkspaceSession()?.userId ?? null;
  const showLeadStageFilter = role !== 'sales-consultant';
  const leadStageOptions =
    role === 'telecaller'
      ? ['all', 'New', 'Contacted', 'Transferred to Sales', 'Lost']
      : role === 'sales-consultant'
        ? [
            'all',
            'Transferred to Sales',
            'Appointment Scheduled',
            'Test Drive',
            'Quotation',
            'Booking',
            'Lost',
          ]
        : ['all', ...lifecycleOptions, 'Test Drive', 'Quotation', 'Booking'];
  // Canonical sources stay available even before this Telecaller's scope has a
  // lead from each one. Keep scoped values too so a newly supported source is
  // visible immediately instead of waiting for a frontend release.
  const sourceOptions = useMemo(
    () => Array.from(new Set([...leadSources, ...data.filters.sources])),
    [data.filters.sources],
  );
  const reasonOptions = useCrmLists().lists.FOLLOWUP_REASONS.options;
  const canOpenFollowups = roleHasNavigationSlug(role, 'follow-ups');
  const canOpenTasks = roleHasNavigationSlug(role, 'tasks');
  const tableRouter = useRouter();
  const [highlightedLeadId, setHighlightedLeadId] = useState<string | null>(null);
  // The ladder still holds, but a blocked action now offers the way through it
  // instead of a dead-end toast: resolve the follow-up here, and the work that
  // was pressed runs straight after.
  const blockedByOpenFollowup = useCallback(
    (lead: LeadRecord, label: string, resume: () => void) => {
      if (!lead.next_followup_at) return false;
      onPendingFollowup({ lead, actionLabel: label, resume });
      return true;
    },
    [onPendingFollowup],
  );
  const advanceLead = useCallback(
    (lead: LeadRecord, destination: string, label: string) => {
      const go = () => tableRouter.push(destination);
      if (blockedByOpenFollowup(lead, label, go)) return;
      go();
    },
    [blockedByOpenFollowup, tableRouter],
  );
  const [dateRangeOpen, setDateRangeOpen] = useState(false);
  const [createdRangeOpen, setCreatedRangeOpen] = useState(false);
  const [saveFilterOpen, setSaveFilterOpen] = useState(false);
  const [savedFilterName, setSavedFilterName] = useState('');
  const [savedFilterError, setSavedFilterError] = useState<string>();
  const [expandedLeadId, setExpandedLeadId] = useState<string | null>(null);
  const visibleRecords = useMemo(() => {
    const matchingRecords = data.records;

    // An unpinned row has no flag entry at all, so compare pin rank explicitly:
    // Number(undefined) is NaN, and a NaN comparator result is read as 0, which
    // would leave every pinned row exactly where it started.
    const pinRank = (leadId: string) => {
      const flag = personalFlags[leadId];
      return flag?.pinned ? (flag.pinnedAt ?? '') : null;
    };

    return [...matchingRecords].sort((left, right) => {
      const leftPin = pinRank(left.id);
      const rightPin = pinRank(right.id);
      if (leftPin === null && rightPin === null) return 0;
      if (leftPin === null) return 1;
      if (rightPin === null) return -1;
      // Newest pin wins, so the lead pinned last sits above earlier pins.
      return rightPin.localeCompare(leftPin);
    });
  }, [data.records, personalFlags]);
  const expandedLead = useMemo(
    () => visibleRecords.find((lead) => lead.id === expandedLeadId) ?? null,
    [expandedLeadId, visibleRecords],
  );
  const phoneHistory = useQuery({
    queryKey: ['lead-phone-history', expandedLead?.organization_id, role, expandedLead?.id],
    retry: retryRpcRead,
    queryFn: ({ signal }) => fetchLeadPhoneHistory(expandedLead!.id, signal),
    enabled: Boolean(expandedLead),
    staleTime: 60_000,
  });
  const historyRecords = useMemo(
    () => phoneHistory.data?.records.filter((lead) => lead.id !== expandedLead?.id) ?? [],
    [expandedLead?.id, phoneHistory.data?.records],
  );
  const historyLeadIds = useMemo(
    () => new Set(historyRecords.map((lead) => lead.id)),
    [historyRecords],
  );
  // An expanded group mixes two kinds of row. Leads the viewer owns are their
  // own opportunities -- a second model, a separate purchase -- and keep their
  // full actions. Everything else is context: greyed, no actions beyond
  // cancelling a transfer to Sales, and for a consultant's out-of-scope rows
  // (`context_only`) not even openable.
  const contextLeadIds = useMemo(
    () =>
      new Set(
        historyRecords
          .filter(
            (lead) =>
              lead.context_only ||
              lead.read_only ||
              !currentUserId ||
              lead.assigned_user_id !== currentUserId,
          )
          .map((lead) => lead.id),
      ),
    [currentUserId, historyRecords],
  );
  const lastHistoryLeadId = useMemo(
    () => (historyRecords.length ? historyRecords[historyRecords.length - 1]?.id : null),
    [historyRecords],
  );
  const togglePhoneHistory = useCallback((lead: LeadRecord) => {
    if (lead.phone_lead_count <= 1) return;
    setExpandedLeadId((current) => (current === lead.id ? null : lead.id));
  }, []);
  useEffect(() => {
    if (expandedLeadId && !visibleRecords.some((lead) => lead.id === expandedLeadId)) {
      setExpandedLeadId(null);
    }
  }, [expandedLeadId, visibleRecords]);
  const focusLeadLookup = useQuery({
    queryKey: ['focus-lead-lookup', focusLeadId],
    queryFn: ({ signal }) => (focusLeadId ? fetchLeadPhone(focusLeadId, signal) : null),
    enabled: Boolean(focusLeadId) && !visibleRecords.some((lead) => lead.id === focusLeadId),
    staleTime: 60_000,
  });

  // If focusLeadId belongs to one of the phone groups on the page, expand that group.
  useEffect(() => {
    if (!focusLeadId) return;
    if (visibleRecords.some((lead) => lead.id === focusLeadId)) return;

    if (focusLeadLookup.data?.phone) {
      const parentGroup = visibleRecords.find((lead) => lead.phone === focusLeadLookup.data?.phone);
      if (parentGroup && expandedLeadId !== parentGroup.id) {
        setExpandedLeadId(parentGroup.id);
      }
    }
  }, [expandedLeadId, focusLeadId, focusLeadLookup.data?.phone, visibleRecords]);

  // Focus & highlight effect when target lead is visible (either top-level or in history)
  useEffect(() => {
    if (!focusLeadId) return;
    const isVisibleDirect = visibleRecords.some((lead) => lead.id === focusLeadId);
    const isVisibleInHistory = historyRecords.some((lead) => lead.id === focusLeadId);

    if (!isVisibleDirect && !isVisibleInHistory) return;

    setHighlightedLeadId(focusLeadId);
    const row = document.getElementById(`lead-row-${focusLeadId}`);
    globalThis.requestAnimationFrame(() => {
      row?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
    const timeout = globalThis.setTimeout(() => {
      setHighlightedLeadId(null);
      onFocusConsumed();
    }, 3_000);
    return () => globalThis.clearTimeout(timeout);
  }, [focusLeadId, historyRecords, onFocusConsumed, visibleRecords]);

  const followupDateLabel = dateRangeFilterLabel(query.followupFrom, query.followupTo);
  const createdDateLabel = dateRangeFilterLabel(query.createdFrom, query.createdTo);
  // Overdue follow-ups lead the list either way; this is the order within them.
  const overdueDirection = leadOverdueDirection(query.sort);
  const columns = useMemo<ColumnDef<LeadRecord>[]>(
    () => [
      {
        id: 'lead_id',
        header: () => (
          <div className="flex items-center gap-1.5">
            <span className="size-6 shrink-0" aria-hidden="true" />
            <span>Lead ID</span>
          </div>
        ),
        cell: ({ row }) => {
          const lead = row.original;
          const isHistoryLead = historyLeadIds.has(lead.id);
          const isContextLead = contextLeadIds.has(lead.id);
          const isLastHistoryLead = lastHistoryLeadId === lead.id;
          const isHighlighted = highlightedLeadId === lead.id;
          return (
            <div className="flex items-center gap-1.5">
              {isHistoryLead ? (
                <div className="relative size-6 shrink-0" aria-hidden="true">
                  <PhoneGroupBranch isLast={isLastHistoryLead} />
                </div>
              ) : lead.phone_lead_count > 1 ? (
                <div className="relative grid size-6 shrink-0 place-items-center">
                  {expandedLeadId === lead.id ? (
                    <div className="pointer-events-none absolute left-[11px] top-1/2 -bottom-6 z-0 w-[2px] bg-blue-500" />
                  ) : null}
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="relative z-10 size-6 shrink-0 text-blue-700 hover:bg-blue-50"
                    aria-expanded={expandedLeadId === lead.id}
                    aria-label={`${expandedLeadId === lead.id ? 'Collapse' : 'Show'} ${lead.phone_lead_count} leads for ${lead.phone}`}
                    title={`${lead.phone_lead_count} leads use this mobile number`}
                    onClick={() => togglePhoneHistory(lead)}
                  >
                    {expandedLeadId === lead.id ? (
                      <ChevronUp className="size-3.5" />
                    ) : (
                      <ChevronDown className="size-3.5" />
                    )}
                  </Button>
                </div>
              ) : (
                <span className="size-6 shrink-0" aria-hidden="true" />
              )}
              {lead.context_only ? (
                <span className="font-medium text-slate-500">L-{shortId(lead.id)}</span>
              ) : (
                <Link
                  href={leadDetailHref(role, row.original.id)}
                  className={cn(
                    'font-medium transition-colors hover:text-primary hover:underline',
                    isHighlighted
                      ? 'font-semibold text-blue-700'
                      : isContextLead
                        ? 'text-slate-500'
                        : 'text-muted-foreground',
                  )}
                >
                  L-{shortId(lead.id)}
                </Link>
              )}
              {!isHistoryLead && lead.phone_lead_count > 1 ? (
                <Badge
                  variant="outline"
                  className="border-blue-200 bg-blue-50 px-1.5 text-[10px] font-semibold text-blue-700"
                >
                  {lead.phone_lead_count} leads
                </Badge>
              ) : null}
            </div>
          );
        },
      },
      {
        accessorKey: 'customer_name',
        header: 'Customer',
        cell: ({ row }) => {
          const { customer_id: customerId, customer_name: customerName, id } = row.original;
          const isHistoryLead = contextLeadIds.has(id);
          // `title` keeps the full name reachable once it ellipsizes.
          if (isHistoryLead) {
            return (
              <span className="block truncate font-normal text-slate-500" title={customerName}>
                {customerName}
              </span>
            );
          }
          // A company lead carries an icon rather than a second line, so the
          // row height stays the same.
          const company =
            row.original.buyer_type === 'COMPANY' ? (row.original.company_name ?? 'Company') : null;
          const companyMark = company ? (
            <span title={`Company lead: ${company}`} className="shrink-0">
              <Building2 className="size-3.5 text-indigo-600" aria-hidden="true" />
              <span className="sr-only">Company lead: {company}</span>
            </span>
          ) : null;
          // Reached by keypad Auto call; opens that call's answers.
          const autoCallId = row.original.auto_contact_call_id;
          const autoMark = autoCallId ? (
            <Link
              href={`/${role}/calls/${autoCallId}/auto-call`}
              className="shrink-0"
              title={
                row.original.auto_contact_verified_at
                  ? 'Contacted by auto call, verified'
                  : 'Contacted by auto call. Open to review and verify'
              }
            >
              <Badge
                variant={row.original.auto_contact_verified_at ? 'success' : 'violet'}
                className="gap-0.5 px-1.5 py-0 text-[10px]"
              >
                {row.original.auto_contact_verified_at ? (
                  <BadgeCheck className="size-3" aria-hidden="true" />
                ) : null}
                Auto call
              </Badge>
            </Link>
          ) : null;
          if (!customerId)
            return (
              <span className="flex min-w-0 items-center gap-1.5">
                <span className="block truncate font-semibold text-foreground" title={customerName}>
                  {customerName}
                </span>
                {companyMark}
                {autoMark}
                {role === 'telecaller' ? <AutoCallLiveMark leadId={id} /> : null}
              </span>
            );
          return (
            <span className="flex min-w-0 items-center gap-1.5">
              <Link
                href={customerDetailHref(role, customerId)}
                title={customerName}
                className="block truncate font-semibold text-foreground hover:text-primary hover:underline"
              >
                {customerName}
              </Link>
              {companyMark}
              {autoMark}
              {role === 'telecaller' ? <AutoCallLiveMark leadId={id} /> : null}
            </span>
          );
        },
      },
      ...(isManagerView
        ? [
            {
              id: 'assigned_consultant',
              // The lead's owner, telecaller or consultant.
              header: 'Owner',
              cell: ({ row }: { row: { original: LeadRecord } }) => {
                const isHistoryLead = contextLeadIds.has(row.original.id);
                return (
                  <span
                    className={cn(
                      'whitespace-nowrap font-medium',
                      isHistoryLead ? 'font-normal text-slate-500' : undefined,
                    )}
                  >
                    {row.original.assigned_user_name ?? 'Unassigned'}
                  </span>
                );
              },
            } satisfies ColumnDef<LeadRecord>,
          ]
        : []),
      {
        accessorKey: 'phone',
        header: 'Mobile',
        cell: ({ getValue, row }) => {
          const isHistoryLead = contextLeadIds.has(row.original.id);
          const phone = String(getValue() ?? '');
          // The column is dense and every Indian mobile is the same ten digits,
          // so the country code is noise here and lives on the tooltip instead.
          return (
            <span
              title={formatInternationalPhone(phone)}
              className={
                isHistoryLead ? 'font-normal text-slate-500' : 'font-medium text-heading-soft'
              }
            >
              {formatNationalPhone(phone)}
            </span>
          );
        },
      },
      {
        accessorKey: 'interested_model',
        header: 'Model',
        cell: ({ getValue, row }) => {
          const isHistoryLead = contextLeadIds.has(row.original.id);
          return (
            <span className={isHistoryLead ? 'text-slate-500' : undefined}>
              {String(getValue() ?? '—')}
            </span>
          );
        },
      },
      {
        accessorKey: 'source',
        header: 'Source',
        cell: ({ getValue, row }) => {
          const isHistoryLead = contextLeadIds.has(row.original.id);
          return (
            <span className={isHistoryLead ? 'text-slate-500' : undefined}>
              {String(getValue() ?? '—')}
            </span>
          );
        },
      },
      {
        accessorKey: 'lead_stage',
        header: 'Lead stage',
        cell: ({ row }) => {
          const lead = row.original;
          const isHistoryLead = contextLeadIds.has(lead.id);
          const stage = leadStageLabel(lead.lead_stage, Boolean(lead.next_followup_at));
          const stageDestination = stageFocusDestinations[stage];
          const destination =
            stageDestination && roleHasNavigationSlug(role, stageDestination.slug)
              ? {
                  href: focusRowHref(
                    `/${role}/${stageDestination.slug}`,
                    lead.id,
                    stageDestination.params,
                  ),
                  actionLabel: stageDestination.actionLabel,
                }
              : {
                  href: leadDetailHref(role, lead.id),
                  actionLabel: 'Open lead details',
                };
          // Who the lead now sits with in Sales. Only a Sales Consultant is
          // named: a lead still with a Telecaller shows nothing, and so does a
          // consultant's own lead. Manager views have a Consultant column.
          const consultantName =
            !isManagerView && lead.assigned_user_id !== currentUserId
              ? lead.assigned_consultant_name?.trim()
              : null;
          // A consultant sees the other direction: who handed the lead over.
          const handedOffBy =
            role === 'sales-consultant' && lead.assigned_user_id === currentUserId
              ? lead.handed_off_by_name?.trim()
              : null;
          const ownerLine = consultantName
            ? { text: consultantName, title: `Sales Consultant: ${consultantName}` }
            : handedOffBy
              ? { text: `from ${handedOffBy}`, title: `Handed over by ${handedOffBy}` }
              : null;
          return (
            <div className="flex min-w-0 flex-col items-start gap-0.5">
              {lead.context_only ? (
                <Badge
                  variant={leadStageVariant(stage)}
                  className="rounded px-2 py-0 text-[10px] opacity-60 grayscale-[30%]"
                >
                  {stage}
                </Badge>
              ) : (
                <StageBadge
                  value={stage}
                  href={destination.href}
                  actionLabel={destination.actionLabel}
                  customerName={lead.customer_name}
                  isMuted={isHistoryLead}
                />
              )}
              {ownerLine ? (
                <span
                  className={cn(
                    'max-w-36 truncate text-[10px] leading-3 text-muted-foreground',
                    isHistoryLead && 'text-slate-400',
                  )}
                  title={ownerLine.title}
                >
                  {ownerLine.text}
                </span>
              ) : null}
            </div>
          );
        },
      },
      {
        accessorKey: 'temperature',
        header: 'Temperature',
        cell: ({ row }) => {
          const isHistoryLead = contextLeadIds.has(row.original.id);
          if (canUpdate && !row.original.read_only && !isHistoryLead) {
            return (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    className="h-6 w-full justify-between px-0 hover:bg-transparent"
                    disabled={pendingTemperatureLeadId === row.original.id}
                    aria-label={`Change temperature for ${row.original.customer_name}`}
                  >
                    <TemperatureBadge value={row.original.temperature} />
                    <ChevronDown
                      aria-hidden="true"
                      className="size-3 shrink-0 text-muted-foreground"
                    />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" className="min-w-36">
                  <DropdownMenuLabel className="text-xs">Set temperature</DropdownMenuLabel>
                  {temperatureOptions.map((temperature) => (
                    <DropdownMenuItem
                      key={temperature}
                      disabled={temperature === row.original.temperature}
                      onSelect={() => onTemperatureChange(row.original, temperature)}
                    >
                      <TemperatureBadge value={temperature} />
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            );
          }
          return (
            <span className={isHistoryLead ? 'opacity-60 grayscale-[30%]' : undefined}>
              <TemperatureBadge value={row.original.temperature} />
            </span>
          );
        },
      },
      {
        accessorKey: 'created_at',
        header: 'Created',
        cell: ({ getValue, row }) => {
          const createdAt = String(getValue());
          const isHistoryLead = contextLeadIds.has(row.original.id);
          return (
            <Tooltip>
              <TooltipTrigger asChild>
                <span
                  tabIndex={0}
                  className={cn(
                    'cursor-help whitespace-nowrap underline decoration-dotted underline-offset-4 outline-none focus-visible:ring-2 focus-visible:ring-ring',
                    isHistoryLead && 'text-slate-400',
                  )}
                  aria-label={`${formatCompactDate(createdAt)}. Lead age ${formatLeadAge(createdAt)}`}
                >
                  {formatCompactDate(createdAt)}
                </span>
              </TooltipTrigger>
              <TooltipContent side="top">Lead age: {formatLeadAge(createdAt)}</TooltipContent>
            </Tooltip>
          );
        },
      },
      {
        accessorKey: 'updated_at',
        header: 'Last activity',
        cell: ({ getValue, row }) => {
          const isHistoryLead = contextLeadIds.has(row.original.id);
          return (
            <span className={isHistoryLead ? 'text-slate-400' : undefined}>
              {formatCompactDate(String(getValue()))}
            </span>
          );
        },
      },
      {
        accessorKey: 'next_followup_at',
        header: 'Next follow-up',
        cell: ({ row }) => {
          const isHistoryLead = contextLeadIds.has(row.original.id);
          return (
            <span className={isHistoryLead ? 'text-slate-400' : undefined}>
              {formatCompactDate(row.original.next_followup_at)}
            </span>
          );
        },
      },
      {
        id: 'actions',
        header: 'Actions',
        cell: ({ row }) => {
          // Context rows in an expanded group carry no actions -- not even
          // View -- with one exception: a lead in the viewer's scope that now
          // sits with a Sales Consultant is a handoff, and the telecaller can
          // pull it back or move it to another consultant from here. Without
          // this only the group's head row could ever be cancelled.
          const isGroupHandoff =
            contextLeadIds.has(row.original.id) &&
            !row.original.context_only &&
            Boolean(row.original.assigned_consultant_name);
          if (contextLeadIds.has(row.original.id) && !isGroupHandoff) return null;
          // A lead with Sales opens from the row itself, and the consultant's
          // name already sits under the stage badge. The only action left is
          // pulling the transfer back.
          if (row.original.read_only || isGroupHandoff) {
            // At any Sales stage -- follow-up, visit, test drive, quotation or
            // booking -- the telecaller can pull the lead back; its history
            // stays and the timeline carries on.
            const canCancel =
              canCancelSalesHandoff &&
              (row.original.lifecycle_status === 'Transferred to Sales' ||
                row.original.lifecycle_status === 'Appointment Scheduled');
            if (!canCancel) return null;
            return (
              <div className="flex justify-end">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-7 text-xs text-rose-600 hover:text-rose-700"
                  aria-label={`Cancel transfer for ${row.original.customer_name}`}
                  onClick={(event) => {
                    event.stopPropagation();
                    onCancelSalesHandoff(row.original);
                  }}
                >
                  <Undo2 className="size-3.5" />
                  Cancel transfer
                </Button>
              </div>
            );
          }

          return (
            <div className="flex items-center justify-end gap-0.5">
              {!row.original.customer_id && canLinkCustomer ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="size-7 text-blue-600"
                  aria-label={`Review possible customer match for ${row.original.customer_name}`}
                  title="Review possible customer match"
                  onClick={() => onMatchCustomer(row.original)}
                >
                  <UserRoundPlus className="size-3.5" />
                </Button>
              ) : null}
              <VoiceDialButton
                phone={row.original.phone}
                name={row.original.customer_name}
                onDialed={() => {
                  if (role === 'telecaller') {
                    onIntakeContact(row.original, 'CALL');
                  } else {
                    onSalesContact(row.original, 'CALL');
                  }
                }}
              />
              {canProviderCall ? (
                // Dealership calling goes through TeleCMI so the customer sees the
                // dealership line; the handset dialer stays available beside it.
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="size-7 text-emerald-600"
                      aria-label={`Call ${row.original.customer_name}`}
                      title={`Call ${row.original.customer_name}`}
                    >
                      <Phone className="size-3.5" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="min-w-52">
                    <DropdownMenuLabel className="text-xs">
                      Call {row.original.customer_name}
                    </DropdownMenuLabel>
                    <DropdownMenuItem
                      disabled={!row.original.customer_id && !canLinkCustomer}
                      title={
                        !row.original.customer_id && !canLinkCustomer
                          ? 'Ask your manager to link this lead to a customer first.'
                          : undefined
                      }
                      onSelect={() => onProviderCall(row.original)}
                    >
                      <PhoneCall className="size-3.5" />
                      Call through CRM
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem asChild>
                      <a
                        href={`tel:${row.original.phone}`}
                        onClick={() => {
                          if (role === 'telecaller') {
                            onIntakeContact(row.original, 'CALL');
                          } else {
                            onSalesContact(row.original, 'CALL');
                          }
                        }}
                      >
                        <Smartphone className="size-3.5" />
                        Call from my phone
                      </a>
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : (
                <Button asChild variant="ghost" size="icon" className="size-7 text-emerald-600">
                  <a
                    href={`tel:${row.original.phone}`}
                    aria-label={`Call ${row.original.customer_name}`}
                    onClick={() => {
                      if (role === 'telecaller') {
                        onIntakeContact(row.original, 'CALL');
                      } else {
                        onSalesContact(row.original, 'CALL');
                      }
                    }}
                  >
                    <Phone className="size-3.5" />
                  </a>
                </Button>
              )}
              {canProviderWhatsApp ? (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="size-7 text-emerald-600"
                      aria-label={`WhatsApp ${row.original.customer_name}`}
                      title={`WhatsApp ${row.original.customer_name}`}
                      disabled={pendingWhatsAppLeadId === row.original.id}
                    >
                      <WhatsAppIcon className="size-4" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="min-w-56">
                    <DropdownMenuLabel className="text-xs">
                      WhatsApp {row.original.customer_name}
                    </DropdownMenuLabel>
                    <DropdownMenuItem
                      onSelect={() => onProviderWhatsApp(row.original, 'WHATSAPP_PERSONAL')}
                    >
                      <WhatsAppIcon className="size-3.5" />
                      My WhatsApp
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      onSelect={() => onProviderWhatsApp(row.original, 'WHATSAPP_BUSINESS')}
                    >
                      <WhatsAppIcon className="size-3.5" />
                      WhatsApp API
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem asChild>
                      <a
                        href={toWhatsAppClickToChatUrl(row.original.phone)}
                        target="_blank"
                        rel="noreferrer"
                        onClick={() => {
                          if (role === 'telecaller') {
                            onIntakeContact(row.original, 'WHATSAPP');
                          } else {
                            onSalesContact(row.original, 'WHATSAPP');
                          }
                        }}
                      >
                        <Smartphone className="size-3.5" />
                        WhatsApp on my phone
                      </a>
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : (
                <Button asChild variant="ghost" size="icon" className="size-7 text-emerald-600">
                  <a
                    href={toWhatsAppClickToChatUrl(row.original.phone)}
                    target="_blank"
                    rel="noreferrer"
                    aria-label={`WhatsApp ${row.original.customer_name}`}
                    title={`WhatsApp ${row.original.customer_name}`}
                    onClick={() => {
                      if (role === 'telecaller') {
                        onIntakeContact(row.original, 'WHATSAPP');
                      } else {
                        onSalesContact(row.original, 'WHATSAPP');
                      }
                    }}
                  >
                    <WhatsAppIcon className="size-4" />
                  </a>
                </Button>
              )}
              {canScheduleFollowups ? (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="size-7 text-blue-600"
                      aria-label={`Schedule a follow-up for ${row.original.customer_name}`}
                      title={`Schedule a follow-up for ${row.original.customer_name}`}
                    >
                      <CalendarDays className="size-3.5" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="min-w-60">
                    <DropdownMenuLabel className="text-xs">Schedule follow-up</DropdownMenuLabel>
                    {reasonOptions.map((reason) => (
                      <DropdownMenuItem
                        key={reason}
                        onSelect={(event) => {
                          const schedule = () => onScheduleFollowup(row.original, reason);
                          if (
                            blockedByOpenFollowup(
                              row.original,
                              'scheduling another follow-up',
                              schedule,
                            )
                          ) {
                            event.preventDefault();
                            return;
                          }
                          schedule();
                        }}
                      >
                        <CalendarDays className="size-4" /> {reason}
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : canOpenFollowups ? (
                <Button asChild variant="ghost" size="icon" className="size-7 text-blue-600">
                  <Link
                    href={`/${role}/follow-ups?q=${encodeURIComponent(row.original.id)}`}
                    aria-label={`Open follow-ups for ${row.original.customer_name}`}
                    title={`Open follow-ups for ${row.original.customer_name}`}
                  >
                    <CalendarDays className="size-3.5" />
                  </Link>
                </Button>
              ) : null}
              {canTransferToSales && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <span
                      tabIndex={canHandOffToSales(row.original) ? undefined : 0}
                      className={cn(
                        'inline-flex',
                        !canHandOffToSales(row.original) && 'cursor-not-allowed',
                      )}
                    >
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="size-7 text-violet-600 disabled:text-muted-foreground"
                        disabled={!canHandOffToSales(row.original)}
                        aria-label={`Transfer ${row.original.customer_name} to Sales`}
                        onClick={() => {
                          const transfer = () => onTransferToSales(row.original);
                          if (
                            blockedByOpenFollowup(row.original, 'the transfer to Sales', transfer)
                          )
                            return;
                          transfer();
                        }}
                      >
                        <ArrowRightLeft className="size-3.5" />
                      </Button>
                    </span>
                  </TooltipTrigger>
                  <TooltipContent side="top">
                    {canHandOffToSales(row.original)
                      ? `Transfer ${row.original.customer_name} to Sales`
                      : salesHandoffBlockedReason(row.original)}
                  </TooltipContent>
                </Tooltip>
              )}
              {canCreateTasks && canOpenTasks && (
                <Button asChild variant="ghost" size="icon" className="size-7 text-blue-600">
                  <Link
                    href={`/${role}/tasks?action=create&lead=${encodeURIComponent(row.original.id)}&customer=${encodeURIComponent(row.original.customer_name)}&phone=${encodeURIComponent(row.original.phone)}&model=${encodeURIComponent(row.original.interested_model ?? '')}`}
                    aria-label={`Create task for ${row.original.customer_name}`}
                    title={`Create task for ${row.original.customer_name}`}
                  >
                    <ListTodo className="size-3.5" />
                  </Link>
                </Button>
              )}
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className={`size-7 ${
                  personalFlags[row.original.id]?.pinned
                    ? 'text-blue-700 hover:text-blue-800'
                    : 'text-muted-foreground hover:text-blue-700'
                }`}
                aria-label={`${personalFlags[row.original.id]?.pinned ? 'Unpin' : 'Pin'} ${row.original.customer_name}`}
                title={`${personalFlags[row.original.id]?.pinned ? 'Unpin' : 'Pin'} to the top for me`}
                disabled={personalFlagsPending}
                onClick={() =>
                  onPersonalFlagChange(
                    row.original.id,
                    'pinned',
                    !personalFlags[row.original.id]?.pinned,
                  )
                }
              >
                <Pin
                  className={`size-3.5 ${personalFlags[row.original.id]?.pinned ? 'fill-current' : ''}`}
                />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className={`size-7 ${
                  personalFlags[row.original.id]?.starred
                    ? 'text-amber-500 hover:text-amber-600'
                    : 'text-muted-foreground hover:text-amber-500'
                }`}
                aria-label={`${personalFlags[row.original.id]?.starred ? 'Remove star from' : 'Star'} ${row.original.customer_name}`}
                title={`${personalFlags[row.original.id]?.starred ? 'Remove star' : 'Star'} for me`}
                disabled={personalFlagsPending}
                onClick={() =>
                  onPersonalFlagChange(
                    row.original.id,
                    'starred',
                    !personalFlags[row.original.id]?.starred,
                  )
                }
              >
                <Star
                  className={`size-3.5 ${personalFlags[row.original.id]?.starred ? 'fill-current' : ''}`}
                />
              </Button>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="size-7"
                    aria-label="More lead actions"
                  >
                    <MoreVertical className="size-3.5" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="min-w-60">
                  {canAssign && (
                    <DropdownMenuItem onSelect={() => onAssign(row.original)}>
                      <UserRoundPlus className="size-4" /> Assign / reassign
                    </DropdownMenuItem>
                  )}
                  {canUpdate &&
                    (row.original.lifecycle_status === 'Lost' && role === 'telecaller' ? (
                      // A telecaller's lost lead goes back to where intake left
                      // it. `update_lead` refuses New once a lead was contacted,
                      // and an uncontacted one must not be stamped as contacted;
                      // New Today / Pending / SLA Risk then derive from its age.
                      <DropdownMenuItem
                        onSelect={() =>
                          onEdit(row.original, {
                            lifecycleStatus: row.original.first_contacted_at ? 'Contacted' : 'New',
                          })
                        }
                      >
                        <Undo2 className="size-4" /> Reopen lead
                      </DropdownMenuItem>
                    ) : (
                      <DropdownMenuItem
                        disabled={row.original.lifecycle_status === 'Lost'}
                        onSelect={() => onEdit(row.original, { lifecycleStatus: 'Lost' })}
                      >
                        Mark as lost
                      </DropdownMenuItem>
                    ))}
                  {row.original.customer_id && canScheduleAppointments && (
                    <>
                      {canUpdate && <DropdownMenuSeparator />}
                      <DropdownMenuLabel className="px-2 py-1 text-[11px] uppercase tracking-wide text-muted-foreground">
                        Schedule appointment
                      </DropdownMenuLabel>
                      {appointmentTypes.map((type) => (
                        <DropdownMenuItem
                          key={type}
                          onSelect={(event) => {
                            const book = () => onScheduleAppointment(row.original, type);
                            if (
                              blockedByOpenFollowup(row.original, 'booking an appointment', book)
                            ) {
                              event.preventDefault();
                              return;
                            }
                            book();
                          }}
                        >
                          <CalendarDays className="size-4" /> {type}
                        </DropdownMenuItem>
                      ))}
                    </>
                  )}
                  {row.original.customer_id && canScheduleTestDrives && (
                    <>
                      {(canUpdate || canScheduleAppointments) && <DropdownMenuSeparator />}
                      <DropdownMenuItem
                        onSelect={(event) => {
                          event.preventDefault();
                          advanceLead(
                            row.original,
                            `/${role}/test-drives?action=create&lead=${encodeURIComponent(row.original.id)}&q=${encodeURIComponent(row.original.phone)}`,
                            'a test drive',
                          );
                        }}
                      >
                        <CalendarDays className="size-4" /> Schedule test drive
                      </DropdownMenuItem>
                    </>
                  )}
                  {roleHasNavigationSlug(role, 'quotations') && (
                    <>
                      {(canUpdate ||
                        (row.original.customer_id && canScheduleAppointments) ||
                        (row.original.customer_id && canScheduleTestDrives)) && (
                        <DropdownMenuSeparator />
                      )}
                      <DropdownMenuItem
                        onSelect={(event) => {
                          event.preventDefault();
                          advanceLead(
                            row.original,
                            `/${role}/quotations?action=create&lead=${encodeURIComponent(row.original.id)}`,
                            'a quotation',
                          );
                        }}
                      >
                        Create quotation
                      </DropdownMenuItem>
                    </>
                  )}
                  {roleHasNavigationSlug(role, 'bookings') && (
                    <>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem
                        onSelect={(event) => {
                          event.preventDefault();
                          advanceLead(
                            row.original,
                            `/${role}/bookings?action=create&lead=${encodeURIComponent(row.original.id)}`,
                            'a booking',
                          );
                        }}
                      >
                        Create booking
                      </DropdownMenuItem>
                    </>
                  )}
                  {canAskReview && !historyLeadIds.has(row.original.id) && (
                    <>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem onSelect={() => onAskReview(row.original)}>
                        <Star className="size-4" /> Ask for a review
                      </DropdownMenuItem>
                    </>
                  )}
                  {canAskValuation &&
                    !historyLeadIds.has(row.original.id) &&
                    row.original.lifecycle_status !== 'Lost' &&
                    row.original.customer_id && (
                      <DropdownMenuItem onSelect={() => onAskValuation(row.original)}>
                        <Repeat2 className="size-4" /> Ask for old-car valuation
                      </DropdownMenuItem>
                    )}
                  {canRequestDuplicateDeletion &&
                    !historyLeadIds.has(row.original.id) &&
                    row.original.phone_lead_count > 1 &&
                    row.original.lifecycle_status === 'New' &&
                    !row.original.first_contacted_at &&
                    !row.original.next_followup_at && (
                      <>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem
                          className="text-destructive focus:text-destructive"
                          onSelect={() => onRequestDuplicateDeletion(row.original)}
                        >
                          <Trash2 className="size-4" /> Request duplicate removal
                        </DropdownMenuItem>
                      </>
                    )}
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          );
        },
      },
    ],
    [
      reasonOptions,
      canAssign,
      canOpenFollowups,
      canOpenTasks,
      canCreateTasks,
      canScheduleFollowups,
      canScheduleAppointments,
      canScheduleTestDrives,
      canTransferToSales,
      canCancelSalesHandoff,
      canLinkCustomer,
      canRequestDuplicateDeletion,
      canUpdate,
      advanceLead,
      blockedByOpenFollowup,
      isManagerView,
      currentUserId,
      onAssign,
      onEdit,
      onTemperatureChange,
      pendingTemperatureLeadId,
      onScheduleFollowup,
      onScheduleAppointment,
      onSalesContact,
      onIntakeContact,
      canProviderCall,
      onProviderCall,
      canProviderWhatsApp,
      onProviderWhatsApp,
      pendingWhatsAppLeadId,
      onMatchCustomer,
      onTransferToSales,
      onCancelSalesHandoff,
      onRequestDuplicateDeletion,
      canAskReview,
      onAskReview,
      canAskValuation,
      onAskValuation,
      onPersonalFlagChange,
      personalFlagsPending,
      role,
      personalFlags,
      expandedLeadId,
      historyLeadIds,
      contextLeadIds,
      lastHistoryLeadId,
      highlightedLeadId,
      togglePhoneHistory,
    ],
  );
  // A lost lead has no next follow-up, so the Lost view shows why it was lost in
  // that column instead.
  const lostView = query.status === 'lost';
  const shownColumns = useMemo<ColumnDef<LeadRecord>[]>(
    () =>
      lostView
        ? columns.map((column) =>
            column.id === 'next_followup_at' ||
            ('accessorKey' in column && column.accessorKey === 'next_followup_at')
              ? {
                  id: 'lost_reason',
                  header: 'Loss reason',
                  cell: ({ row }) => (
                    <span className="text-xs">{row.original.lost_reason?.trim() || '—'}</span>
                  ),
                }
              : column,
          )
        : columns,
    [columns, lostView],
  );
  // TanStack Table returns an imperative model; React Compiler intentionally skips this hook.
  // eslint-disable-next-line react-hooks/incompatible-library
  const table = useReactTable({
    data: visibleRecords,
    columns: shownColumns,
    // Key rows by lead, not position, so a refetch that reorders or narrows the
    // page keeps each row's DOM (and any open row menu) attached to its lead.
    getRowId: (lead) => lead.id,
    getCoreRowModel: getCoreRowModel(),
    manualPagination: true,
    manualSorting: true,
    rowCount: data.total,
  });
  // The expanded rows reuse the exact role preset and actions from the parent
  // table; they are merely a second TanStack row model loaded on demand.
  const historyTable = useReactTable({
    data: historyRecords,
    columns,
    getRowId: (lead) => lead.id,
    getCoreRowModel: getCoreRowModel(),
  });
  // A 100-row page is ~7k DOM nodes and ~1.1k row controls, so only the rows in
  // view (plus overscan) are mounted. An expanded phone group or a focused row
  // needs every row in the DOM, so virtualization steps aside for those.
  const leadRows = table.getRowModel().rows;
  const virtualizeRows =
    leadRows.length > VIRTUALIZE_LEAD_ROWS_ABOVE &&
    !expandedLeadId &&
    !focusLeadId &&
    !highlightedLeadId;
  // At 100 rows the table scrolls inside its own bounded area and only the rows
  // in view (plus overscan) are mounted.
  const tableScrollRef = useRef<HTMLDivElement>(null);
  const rowVirtualizer = useVirtualizer({
    count: leadRows.length,
    // The Table primitive's own wrapper is the scroller, so the header can stick.
    getScrollElement: () =>
      (tableScrollRef.current?.firstElementChild as HTMLElement | null) ?? null,
    estimateSize: () => LEAD_ROW_ESTIMATED_HEIGHT,
    overscan: 8,
    enabled: virtualizeRows,
    getItemKey: (index) => leadRows[index]?.id ?? index,
  });
  const virtualRows = virtualizeRows ? rowVirtualizer.getVirtualItems() : null;
  const renderedLeadRows = virtualRows
    ? virtualRows.map((item) => leadRows[item.index]!)
    : leadRows;
  const topSpacer = virtualRows?.length ? virtualRows[0]!.start : 0;
  const bottomSpacer = virtualRows?.length
    ? rowVirtualizer.getTotalSize() - virtualRows[virtualRows.length - 1]!.end
    : 0;
  const pages = Math.max(1, Math.ceil(data.total / query.pageSize));
  const pageNumbers = Array.from({ length: Math.min(5, pages) }, (_, index) =>
    Math.min(Math.max(query.page - 2, 1) + index, pages),
  ).filter((value, index, values) => index === 0 || value > values[index - 1]!);
  const hasFilters = Boolean(
    query.search ||
    query.model ||
    query.source ||
    query.stage !== 'all' ||
    query.temperature !== 'all' ||
    query.buyerType !== 'all' ||
    query.followupFrom ||
    query.followupTo ||
    query.createdFrom ||
    query.createdTo ||
    query.branch ||
    query.team ||
    query.owner,
  );
  const savedFilterLimitReached = savedFilters.length >= MAX_SAVED_LEAD_FILTERS;
  const openSaveFilter = () => {
    setSavedFilterName('');
    setSavedFilterError(undefined);
    setSaveFilterOpen(true);
  };
  const saveCurrentFilter = async () => {
    const name = savedFilterName.trim();
    if (!name) {
      setSavedFilterError('Enter a name for this filter.');
      return;
    }
    try {
      await onSaveSavedFilter(name, savedLeadFilterValues(query));
      setSaveFilterOpen(false);
      toast.add({
        type: 'success',
        title: 'Filter saved',
        description: `“${name}” is ready to use.`,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      setSavedFilterError(
        message === 'SAVED_LEAD_FILTER_LIMIT_REACHED'
          ? 'You can save up to 5 filters. Remove one to save another.'
          : 'This filter could not be saved. Please try again.',
      );
    }
  };

  return (
    <div className="space-y-4">
      <Card className="overflow-hidden border-slate-200/90 shadow-none">
        <CardHeader className="space-y-0 p-0">
          <div className="bg-white px-3 py-3.5 sm:px-5">
            <div
              className={cn(
                'grid grid-cols-2 items-end gap-2.5 sm:grid-cols-4',
                showLeadStageFilter
                  ? 'lg:grid-cols-[1.3fr_.85fr_.8fr_.95fr_.9fr_.9fr_1fr_1fr_auto]'
                  : 'lg:grid-cols-[1.3fr_.9fr_.85fr_.95fr_.9fr_1fr_1fr_auto]',
              )}
            >
              <div className="relative col-span-2 min-w-0 sm:col-span-4 lg:col-span-1">
                <Search className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
                <Input
                  value={query.search}
                  onChange={(event) => onQueryChange({ search: event.target.value, page: 1 })}
                  className="h-8 bg-white pl-9 text-[10px]"
                  placeholder="Search by name or mobile…"
                />
              </div>
              <label className="grid min-w-0 gap-1 text-[10px] font-medium text-label">
                Model
                <Select
                  value={query.model || 'all'}
                  onValueChange={(model) =>
                    onQueryChange({ model: model === 'all' ? '' : model, page: 1 })
                  }
                >
                  <SelectTrigger className="h-8 bg-white text-[10px]">
                    <SelectValue placeholder="All models" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">All models</SelectItem>
                    {data.filters.models.map((model) => (
                      <SelectItem key={model} value={model}>
                        {model}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </label>
              <label className="grid min-w-0 gap-1 text-[10px] font-medium text-label">
                Source
                <Select
                  value={query.source || 'all'}
                  onValueChange={(source) =>
                    onQueryChange({ source: source === 'all' ? '' : source, page: 1 })
                  }
                >
                  <SelectTrigger className="h-8 bg-white text-[10px]">
                    <SelectValue placeholder="All sources" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">All sources</SelectItem>
                    {sourceOptions.map((source) => (
                      <SelectItem key={source} value={source}>
                        {source}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </label>
              {showLeadStageFilter && (
                <label className="grid min-w-0 gap-1 text-[10px] font-medium text-label">
                  Lead stage
                  <Select
                    value={query.stage}
                    onValueChange={(stage) =>
                      onQueryChange({ stage: stage as LeadStageFilter, page: 1 })
                    }
                  >
                    <SelectTrigger className="h-8 bg-white text-[10px]">
                      <SelectValue placeholder="All lead stages" />
                    </SelectTrigger>
                    <SelectContent>
                      {leadStageOptions.map((stage) => (
                        <SelectItem key={stage} value={stage}>
                          {stage === 'all' ? 'All lead stages' : stage}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </label>
              )}
              <label className="grid min-w-0 gap-1 text-[10px] font-medium text-label">
                Temperature
                <Select
                  value={query.temperature}
                  onValueChange={(temperature) =>
                    onQueryChange({ temperature: temperature as LeadTemperatureFilter, page: 1 })
                  }
                >
                  <SelectTrigger className="h-8 bg-white text-[10px]">
                    <SelectValue placeholder="All temperatures" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">All temperatures</SelectItem>
                    {temperatureOptions.map((temperature) => (
                      <SelectItem key={temperature} value={temperature}>
                        {temperature[0] + temperature.slice(1).toLowerCase()}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </label>
              <label className="grid min-w-0 gap-1 text-[10px] font-medium text-label">
                Buyer type
                <Select
                  value={query.buyerType}
                  onValueChange={(buyerType) =>
                    onQueryChange({ buyerType: buyerType as LeadBuyerTypeFilter, page: 1 })
                  }
                >
                  <SelectTrigger className="h-8 bg-white text-[10px]">
                    <SelectValue placeholder="Individual & company" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">Individual &amp; company</SelectItem>
                    <SelectItem value="INDIVIDUAL">{leadBuyerTypeLabels.INDIVIDUAL}</SelectItem>
                    <SelectItem value="COMPANY">{leadBuyerTypeLabels.COMPANY}</SelectItem>
                  </SelectContent>
                </Select>
              </label>
              <div className="grid min-w-0 gap-1 text-[10px] font-medium text-label">
                Created date
                <Button
                  type="button"
                  variant="outline"
                  className={cn(
                    'h-8 justify-start bg-white px-2 text-[10px] font-normal',
                    query.createdFrom || query.createdTo
                      ? 'text-heading-soft'
                      : 'text-muted-foreground',
                  )}
                  onClick={() => setCreatedRangeOpen(true)}
                >
                  <CalendarDays className="size-3.5 shrink-0 text-blue-600" />
                  <span className="truncate">{createdDateLabel}</span>
                </Button>
              </div>
              <div className="grid min-w-0 gap-1 text-[10px] font-medium text-label">
                Follow-up date
                <Button
                  type="button"
                  variant="outline"
                  // White like the selects beside it: on the page background the
                  // outline button read as a disabled field.
                  className={cn(
                    'h-8 justify-start bg-white px-2 text-[10px] font-normal',
                    query.followupFrom || query.followupTo
                      ? 'text-heading-soft'
                      : 'text-muted-foreground',
                  )}
                  onClick={() => setDateRangeOpen(true)}
                >
                  <CalendarDays className="size-3.5 shrink-0 text-blue-600" />
                  <span className="truncate">{followupDateLabel}</span>
                </Button>
              </div>
              <div className="flex items-center gap-1">
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      variant="outline"
                      className="h-8 w-[108px] whitespace-nowrap bg-white px-2 text-[10px]"
                    >
                      <SlidersHorizontal className="size-3.5" /> Saved Filters
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-64">
                    <DropdownMenuLabel>Saved filters ({savedFilters.length}/5)</DropdownMenuLabel>
                    {!savedFiltersAvailable ? (
                      <DropdownMenuItem disabled>
                        Saved filters need an active CRM session.
                      </DropdownMenuItem>
                    ) : savedFiltersLoading ? (
                      <DropdownMenuItem disabled>Loading saved filters…</DropdownMenuItem>
                    ) : savedFilters.length ? (
                      savedFilters.flatMap((savedFilter) => [
                        <DropdownMenuItem
                          key={`apply-${savedFilter.id}`}
                          onSelect={() => onQueryChange({ ...savedFilter.filters, page: 1 })}
                        >
                          <SlidersHorizontal className="size-3.5 text-blue-600" />
                          <span className="truncate">{savedFilter.name}</span>
                        </DropdownMenuItem>,
                        <DropdownMenuItem
                          key={`remove-${savedFilter.id}`}
                          className="pl-9 text-destructive focus:text-destructive"
                          onSelect={() => {
                            void onRemoveSavedFilter(savedFilter.id).catch(() =>
                              toast.add({
                                type: 'error',
                                title: 'Filter could not be removed',
                                description: 'Please try again.',
                              }),
                            );
                          }}
                        >
                          <X className="size-3.5" /> Remove “{savedFilter.name}”
                        </DropdownMenuItem>,
                      ])
                    ) : (
                      <DropdownMenuItem disabled>No saved filters yet</DropdownMenuItem>
                    )}
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                      disabled={
                        !hasFilters ||
                        !savedFiltersAvailable ||
                        savedFiltersLoading ||
                        savedFilterLimitReached
                      }
                      onSelect={openSaveFilter}
                    >
                      Save current filters
                    </DropdownMenuItem>
                    {savedFilterLimitReached ? (
                      <p className="px-2 py-1.5 text-xs text-muted-foreground">
                        Maximum of 5 saved filters. Remove one to save another.
                      </p>
                    ) : null}
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                      disabled={!hasFilters}
                      onSelect={() =>
                        onQueryChange({
                          ...emptySavedLeadFilterValues(),
                          page: 1,
                        })
                      }
                    >
                      Clear current filters
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
                {/* Only while something is filtering the list, so an empty result
                can be undone in one click without opening the menu. */}
                {hasFilters ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="size-8 shrink-0 text-muted-foreground hover:text-destructive"
                    aria-label="Clear all filters"
                    title="Clear all filters"
                    onClick={() => onQueryChange({ ...emptySavedLeadFilterValues(), page: 1 })}
                  >
                    <X className="size-4" />
                  </Button>
                ) : null}
              </div>
            </div>
            {/* Client Admin and the Business Owner read an older list without these. */}
            {['team-manager', 'showroom-manager', 'gm-sales'].includes(role) ? (
              <LeadPeopleFilter
                value={query}
                onChange={({ branch, team, owner }) =>
                  onQueryChange({ branch, team, owner, page: 1 })
                }
              />
            ) : null}
          </div>
        </CardHeader>
      </Card>
      <Card className="overflow-hidden border-slate-200/90 shadow-none">
        <CardContent className="p-0">
          <div
            ref={tableScrollRef}
            className={cn(
              'transition-opacity',
              virtualizeRows
                ? '[&>div]:max-h-[70vh] [&>div]:overflow-y-auto'
                : '[&>div]:overflow-y-hidden',
              isFetching && 'opacity-65',
            )}
          >
            <Table className="min-w-[1000px]">
              <TableHeader>
                {table.getHeaderGroups().map((group) => (
                  <TableRow key={group.id} className="hover:bg-transparent">
                    {group.headers.map((header) => (
                      <TableHead
                        key={header.id}
                        className={cn(
                          'h-11 whitespace-nowrap bg-slate-50 px-3 text-[10px] font-semibold uppercase tracking-wide text-heading-soft',
                          // Actions sits last, so without this it inherits the
                          // table's leftover width and opens a gap between the
                          // icons and the right edge. w-px collapses the column to
                          // its content and hands the slack back to the text
                          // columns, which are the ones that benefit from it.
                          header.column.id === 'actions' && 'w-px !pr-4 !pl-12',
                          virtualizeRows && 'sticky top-0 z-10',
                        )}
                      >
                        {header.isPlaceholder ? null : header.column.id === 'next_followup_at' ? (
                          // Overdue follow-ups stay on top in both directions; the
                          // toggle only flips the order inside each block.
                          <button
                            type="button"
                            className={cn(
                              '-mx-1.5 inline-flex items-center gap-1 rounded px-1.5 py-1 uppercase tracking-wide hover:bg-slate-200/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                              overdueDirection && 'text-blue-700',
                            )}
                            aria-label={
                              overdueDirection === 'asc'
                                ? 'Next follow-up, overdue first, earliest due on top. Switch to latest due on top.'
                                : 'Next follow-up, overdue first. Switch to earliest due on top.'
                            }
                            title={
                              overdueDirection === 'desc'
                                ? 'Overdue first · latest due on top'
                                : 'Overdue first · earliest due on top'
                            }
                            onClick={() =>
                              onQueryChange({
                                sort: overdueDirection === 'asc' ? 'overdue:desc' : 'updated:desc',
                                page: 1,
                              })
                            }
                          >
                            Next follow-up
                            {overdueDirection === 'desc' ? (
                              <ArrowDown className="size-3" />
                            ) : (
                              <ArrowUp
                                className={cn('size-3', !overdueDirection && 'opacity-40')}
                              />
                            )}
                          </button>
                        ) : header.column.id in dateSortKeys ? (
                          <SortHeader
                            label={String(header.column.columnDef.header)}
                            sort={query.sort}
                            keys={dateSortKeys[header.column.id as keyof typeof dateSortKeys]}
                            onSort={(sort) => onQueryChange({ sort, page: 1 })}
                          />
                        ) : (
                          flexRender(header.column.columnDef.header, header.getContext())
                        )}
                      </TableHead>
                    ))}
                  </TableRow>
                ))}
              </TableHeader>
              <TableBody>
                {topSpacer > 0 ? (
                  <tr aria-hidden="true">
                    <td colSpan={columns.length} style={{ height: topSpacer, padding: 0 }} />
                  </tr>
                ) : null}
                {leadRows.length ? (
                  renderedLeadRows.map((row, renderedIndex) => (
                    <Fragment key={row.id}>
                      <TableRow
                        ref={virtualRows ? rowVirtualizer.measureElement : undefined}
                        data-index={virtualRows?.[renderedIndex]?.index}
                        id={`lead-row-${row.original.id}`}
                        tabIndex={row.original.read_only ? 0 : undefined}
                        aria-label={
                          row.original.read_only
                            ? `Open read-only lead L-${shortId(row.original.id)} for ${row.original.customer_name}`
                            : undefined
                        }
                        title={row.original.read_only ? 'Open read-only lead details' : undefined}
                        className={cn(
                          row.original.read_only &&
                            'cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring',
                          highlightedLeadId === row.original.id
                            ? row.original.next_followup_at &&
                              Date.parse(row.original.next_followup_at) < Date.now() &&
                              row.original.lifecycle_status !== 'Lost'
                              ? 'ring-1 ring-inset ring-blue-200/80 transition-colors duration-500'
                              : focusedRowClassName
                            : expandedLeadId === row.original.id
                              ? 'bg-blue-50/40 hover:bg-blue-50/60 transition-colors duration-500'
                              : 'hover:bg-slate-50/70 transition-colors duration-500',
                          // A lead already handed to Sales is the consultant's
                          // follow-up now; tinting it made the Telecaller's whole
                          // list read as overdue work that is not theirs.
                          !row.original.context_only &&
                            !row.original.read_only &&
                            row.original.lifecycle_status !== 'Lost' &&
                            row.original.next_followup_at &&
                            Date.parse(row.original.next_followup_at) < Date.now() &&
                            overdueTableRowClassName,
                        )}
                        onClick={(event) => {
                          if (!row.original.read_only) return;
                          if (
                            (event.target as HTMLElement).closest(
                              'a, button, input, select, textarea, [role="button"], [role="menuitem"]',
                            )
                          )
                            return;
                          tableRouter.push(leadDetailHref(role, row.original.id));
                        }}
                        onKeyDown={(event) => {
                          if (!row.original.read_only) return;
                          if (event.key !== 'Enter' && event.key !== ' ') return;
                          if (event.target !== event.currentTarget) return;
                          event.preventDefault();
                          tableRouter.push(leadDetailHref(role, row.original.id));
                        }}
                      >
                        {row.getVisibleCells().map((cell) => (
                          <TableCell
                            key={cell.id}
                            className={cn(
                              'whitespace-nowrap px-3 py-2.5 text-xs text-heading-soft',
                              cell.column.id === 'lead_id' && 'relative',
                              cell.column.id === 'customer_name' && 'max-w-[190px]',
                              cell.column.id === 'actions' && 'w-px !pr-4',
                            )}
                          >
                            {renderLeadCell(cell)}
                          </TableCell>
                        ))}
                      </TableRow>
                      {expandedLeadId === row.original.id && phoneHistory.isPending ? (
                        <TableRow className="bg-blue-50/20 hover:bg-blue-50/30">
                          <TableCell
                            colSpan={columns.length}
                            className="px-8 py-2.5 text-xs text-blue-700/80"
                          >
                            Loading all leads for {row.original.phone}…
                          </TableCell>
                        </TableRow>
                      ) : null}
                      {expandedLeadId === row.original.id && phoneHistory.isError ? (
                        <TableRow className="bg-red-50/50 hover:bg-red-50/50">
                          <TableCell
                            colSpan={columns.length}
                            className="px-8 py-2.5 text-xs text-destructive"
                          >
                            The lead history could not be loaded. Collapse this row and try again.
                          </TableCell>
                        </TableRow>
                      ) : null}
                      {expandedLeadId === row.original.id
                        ? historyTable.getRowModel().rows.map((historyRow) => {
                            const historyLead = historyRow.original;
                            // The viewer's own lead in the group is a separate
                            // opportunity (another model, another purchase) and
                            // is worked from here like any other row.
                            const isWorkable = !contextLeadIds.has(historyLead.id);
                            // Another consultant's or telecaller's lead: shown so
                            // the customer's other enquiries are visible, never
                            // opened from here.
                            const isOpenable = !historyLead.context_only;
                            const openLead = () =>
                              tableRouter.push(leadDetailHref(role, historyLead.id));
                            return (
                              <TableRow
                                key={`history-${historyLead.id}`}
                                id={`lead-row-${historyLead.id}`}
                                tabIndex={isOpenable ? 0 : undefined}
                                aria-label={
                                  isOpenable
                                    ? `Open lead L-${shortId(historyLead.id)} for ${historyLead.customer_name}`
                                    : `Lead L-${shortId(historyLead.id)} for ${historyLead.customer_name}, assigned to someone else`
                                }
                                title={
                                  isOpenable
                                    ? `Open lead L-${shortId(historyLead.id)}`
                                    : 'Assigned to someone else — shown for context'
                                }
                                className={
                                  highlightedLeadId === historyLead.id
                                    ? focusedRowClassName
                                    : isWorkable
                                      ? 'cursor-pointer border-b border-b-slate-100/80 transition-colors hover:bg-slate-50/70 focus-visible:bg-slate-50/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring'
                                      : cn(
                                          'bg-slate-50/40 text-slate-500 transition-colors border-b border-b-slate-100/80',
                                          isOpenable &&
                                            'cursor-pointer hover:bg-slate-100/70 focus-visible:bg-slate-100/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring',
                                        )
                                }
                                onClick={(event) => {
                                  if (!isOpenable) return;
                                  if (
                                    (event.target as HTMLElement).closest(
                                      'a, button, input, select, textarea, [role="button"], [role="menuitem"]',
                                    )
                                  )
                                    return;
                                  openLead();
                                }}
                                onKeyDown={(event) => {
                                  if (!isOpenable) return;
                                  if (event.key !== 'Enter' && event.key !== ' ') return;
                                  if (event.target !== event.currentTarget) return;
                                  event.preventDefault();
                                  openLead();
                                }}
                              >
                                {historyRow.getVisibleCells().map((cell) => (
                                  <TableCell
                                    key={`history-${cell.id}`}
                                    className={cn(
                                      'whitespace-nowrap px-3 py-2.5 text-xs',
                                      !isWorkable && 'text-slate-500',
                                      cell.column.id === 'lead_id' && 'relative',
                                      cell.column.id === 'customer_name' && 'max-w-[190px]',
                                      cell.column.id === 'actions' && 'w-px !pr-4',
                                    )}
                                  >
                                    {/* A context row repeats nothing actionable:
                                      its actions cell renders empty. */}
                                    {renderLeadCell(cell)}
                                  </TableCell>
                                ))}
                              </TableRow>
                            );
                          })
                        : null}
                    </Fragment>
                  ))
                ) : (
                  <TableRow>
                    <TableCell colSpan={columns.length} className="h-44 text-center">
                      <p className="font-medium">No leads match this view</p>
                      <p className="mt-1 text-xs text-muted-foreground">
                        Try a different status or search.
                      </p>
                    </TableCell>
                  </TableRow>
                )}
                {bottomSpacer > 0 ? (
                  <tr aria-hidden="true">
                    <td colSpan={columns.length} style={{ height: bottomSpacer, padding: 0 }} />
                  </tr>
                ) : null}
              </TableBody>
            </Table>
          </div>
          <div className="flex flex-col gap-3 border-t px-5 py-3 text-sm lg:flex-row lg:items-center lg:justify-between">
            <p className="text-xs text-label">
              <>
                Showing {data.total ? (query.page - 1) * query.pageSize + 1 : 0} to{' '}
                {Math.min(query.page * query.pageSize, data.total)} of {data.total}{' '}
                {personalView === 'starred' ? 'starred ' : ''}mobile groups ({data.lead_total}{' '}
                {data.lead_total === 1 ? 'lead' : 'leads'})
              </>
            </p>
            <div className="flex items-center gap-1.5">
              <Button
                variant="outline"
                size="icon"
                className="size-8"
                disabled={query.page <= 1}
                onClick={() => onQueryChange({ page: query.page - 1 })}
                aria-label="Previous page"
              >
                <ChevronLeft className="size-4" />
              </Button>
              {pageNumbers.map((page) => (
                <Button
                  key={page}
                  variant={page === query.page ? 'default' : 'outline'}
                  size="icon"
                  className="size-8"
                  onClick={() => onQueryChange({ page })}
                >
                  {page}
                </Button>
              ))}
              {pages > pageNumbers[pageNumbers.length - 1]! && (
                <span className="px-1 text-muted-foreground">…</span>
              )}
              <Button
                variant="outline"
                size="icon"
                className="size-8"
                disabled={query.page >= pages}
                onClick={() => onQueryChange({ page: query.page + 1 })}
                aria-label="Next page"
              >
                <ChevronRight className="size-4" />
              </Button>
              <Select
                value={String(query.pageSize)}
                onValueChange={(value) =>
                  onQueryChange({ pageSize: Number(value) as LeadQuery['pageSize'], page: 1 })
                }
              >
                <SelectTrigger className="ml-3 h-8 w-[112px] text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="25">25 / page</SelectItem>
                  <SelectItem value="50">50 / page</SelectItem>
                  <SelectItem value="100">100 / page</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>
        </CardContent>
        {/* Plain date fields, as on the Follow-ups page. The day stepper used
          here before capped both ends at today, so an upcoming follow-up could
          not be picked at all, and two of them overflowed the dialog. */}
        <DateRangeDialog
          open={dateRangeOpen}
          onOpenChange={setDateRangeOpen}
          title="Follow-up date range"
          description="Show leads with a follow-up scheduled in this period."
          value={{ from: query.followupFrom, to: query.followupTo }}
          onApply={(range) =>
            onQueryChange({ followupFrom: range.from, followupTo: range.to, page: 1 })
          }
        />
        <DateRangeDialog
          open={createdRangeOpen}
          onOpenChange={setCreatedRangeOpen}
          title="Created date range"
          description="Show leads that were created in this period."
          value={{ from: query.createdFrom, to: query.createdTo }}
          pastOnly
          onApply={(range) =>
            onQueryChange({ createdFrom: range.from, createdTo: range.to, page: 1 })
          }
        />
        <Dialog
          open={saveFilterOpen}
          onOpenChange={(open) => {
            setSaveFilterOpen(open);
            if (!open) setSavedFilterError(undefined);
          }}
        >
          <DialogContent size="sm">
            <DialogHeader>
              <DialogTitle>Save current filters</DialogTitle>
              <DialogDescription>
                Save this filter combination for your account on this device. You can keep up to 5.
              </DialogDescription>
            </DialogHeader>
            <form
              className="space-y-4"
              onSubmit={(event) => {
                event.preventDefault();
                void saveCurrentFilter();
              }}
            >
              <label className="grid gap-1.5 text-sm font-medium">
                Filter name
                <Input
                  value={savedFilterName}
                  maxLength={40}
                  autoFocus
                  placeholder="For example, Hot website leads"
                  onChange={(event) => {
                    setSavedFilterName(event.target.value);
                    setSavedFilterError(undefined);
                  }}
                />
              </label>
              {savedFilterError ? (
                <p className="text-sm text-destructive">{savedFilterError}</p>
              ) : null}
              <DialogFooter>
                <Button type="button" variant="outline" onClick={() => setSaveFilterOpen(false)}>
                  Cancel
                </Button>
                <Button type="submit">Save filter</Button>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>
      </Card>
    </div>
  );
}

/**
 * `columns` is rebuilt whenever its callbacks or row state change, which is on
 * most refetches. flexRender mounts a function cell as a component, so each new
 * cell function was a new component type and React remounted every cell: an
 * open "More lead actions" menu closed itself as soon as the list refreshed.
 * Calling the cell function directly returns plain elements that reconcile in
 * place. The cell renderers are hook-free, so this is safe.
 */
function renderLeadCell(cell: Cell<LeadRecord, unknown>) {
  const render = cell.column.columnDef.cell;
  return typeof render === 'function' ? render(cell.getContext()) : render;
}

export function LeadWorkspace({
  spec,
  slug,
  role,
}: {
  spec: PageSpec;
  slug: string;
  role: string;
}) {
  const workspaceSession = useWorkspaceSession();
  const useWorkspaceBootstrap = Boolean(workspaceSession?.organizationId);
  const queryScope = useMemo(
    () =>
      useWorkspaceBootstrap ? workspaceQueryScope(workspaceSession) : (['legacy', role] as const),
    [role, useWorkspaceBootstrap, workspaceSession],
  );
  const bootstrapPermissions: LeadWorkspacePermissions | undefined = useWorkspaceBootstrap
    ? {
        organizationId: workspaceSession!.organizationId as string,
        canCreate: hasWorkspacePermission(workspaceSession, 'lead.create'),
        canAssign: hasWorkspacePermission(workspaceSession, 'lead.assign'),
        canUpdate: hasWorkspacePermission(workspaceSession, 'lead.update'),
        canCreateFollowup: hasWorkspacePermission(workspaceSession, 'followup.create'),
        canCreateTask: hasWorkspacePermission(workspaceSession, 'task.create'),
        canCreateAppointment: hasWorkspacePermission(workspaceSession, 'appointment.create'),
        canManageTestDrive: hasWorkspacePermission(workspaceSession, 'test_drive.manage'),
        canCreateCustomer: hasWorkspacePermission(workspaceSession, 'customer.create'),
        canLinkCustomer: hasWorkspacePermission(workspaceSession, 'customer.link'),
      }
    : undefined;
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const focusLeadId = isUuid(searchParams.get('focus') ?? '') ? searchParams.get('focus') : null;
  const fallbackStatus = getDefaultLeadStatus(slug);
  const [query, setQuery] = useState<LeadQuery>(() => parseLeadQuery(searchParams, fallbackStatus));
  const salesMyLeadsDefaultApplied = useRef(false);
  const [personalView, setPersonalView] = useState<PersonalLeadView>(() =>
    parsePersonalLeadView(searchParams),
  );
  const [createOpen, setCreateOpen] = useState(false);
  const [bulkImportOpen, setBulkImportOpen] = useState(false);
  const [salesLeadMetricsOpen, setSalesLeadMetricsOpen] = useState(true);
  // Sales Consultant and Telecaller both work My Leads as a personal queue.
  // Both role === 'sales-consultant' && slug === 'my-leads' and
  // (role === 'sales-consultant' || role === 'telecaller') && slug === 'my-leads'
  // are satisfied, while also enabling the summary strip across team/showroom/sales/admin lead workspaces.
  const showMyLeadsSummary =
    ((role === 'sales-consultant' || role === 'telecaller') && slug === 'my-leads') ||
    (role === 'sales-consultant' && slug === 'my-leads') ||
    Boolean(
      slug &&
      (slug === 'team-leads' ||
        slug === 'showroom-leads' ||
        slug === 'sales-leads' ||
        slug === 'leads'),
    );
  // Quick add navigates to `?action=create` on a route this workspace may already
  // be mounted on. A lazy useState initialiser only runs at mount, so the param
  // changed and nothing opened until a reload remounted the component. Deriving
  // the open state from the URL instead keeps it correct on client navigation
  // without synchronising state inside an effect.
  const createRequested = searchParams.get('action') === 'create';
  const createDialogOpen = createOpen || createRequested;
  const closeCreateDialog = () => {
    setCreateOpen(false);
    if (!createRequested) return;
    // The param has to go, or reopening would be a navigation to an unchanged
    // URL and Quick add would silently do nothing the second time.
    const nextParams = new URLSearchParams(searchParams.toString());
    nextParams.delete('action');
    const nextQueryString = nextParams.toString();
    router.replace(nextQueryString ? `${pathname}?${nextQueryString}` : pathname, {
      scroll: false,
    });
  };
  const [assignmentLead, setAssignmentLead] = useState<LeadRecord | null>(null);
  const [handoffLead, setHandoffLead] = useState<LeadRecord | null>(null);
  const [providerCallLead, setProviderCallLead] = useState<LeadRecord | null>(null);
  const [handoffCancellationLead, setHandoffCancellationLead] = useState<LeadRecord | null>(null);
  const [editingLead, setEditingLead] = useState<LeadEditRequest | null>(null);
  const [followupShortcut, setFollowupShortcut] = useState<FollowupShortcut | null>(null);
  const [appointmentShortcut, setAppointmentShortcut] = useState<AppointmentShortcut | null>(null);
  const [matchingLead, setMatchingLead] = useState<LeadRecord | null>(null);
  const [callAfterCustomerMatch, setCallAfterCustomerMatch] = useState(false);
  const [duplicateDeletionLead, setDuplicateDeletionLead] = useState<LeadRecord | null>(null);
  const [reviewTarget, setReviewTarget] = useState<ReviewTarget | null>(null);
  const [valuationLead, setValuationLead] = useState<LeadRecord | null>(null);
  const [pendingFollowup, setPendingFollowup] = useState<PendingFollowupRequest | null>(null);
  const debouncedSearch = useDebouncedValue(query.search, 300);
  const requestQuery = useMemo(
    () => ({ ...query, search: debouncedSearch, sort: resolveLeadSort(query) }),
    [debouncedSearch, query],
  );
  const queryClient = useQueryClient();
  const salesConsultantCache = useSalesConsultantCache();
  const personalPreferenceKey = [
    'personal-lead-preferences',
    workspaceSession?.organizationId,
    workspaceSession?.userId,
  ] as const;
  const savedFilterStorageKey =
    workspaceSession?.organizationId && workspaceSession.userId
      ? `${workspaceSession.organizationId}:${workspaceSession.userId}:${role}`
      : null;
  const [savedFilters, setSavedFilters] = useState<SavedLeadFilter[]>([]);
  const [savedFiltersLoadedKey, setSavedFiltersLoadedKey] = useState<string | null>(null);
  const savedFiltersLoading = Boolean(
    savedFilterStorageKey && savedFiltersLoadedKey !== savedFilterStorageKey,
  );
  const personalLeadPreferences = useQuery({
    queryKey: personalPreferenceKey,
    retry: retryRpcRead,
    queryFn: ({ signal }) => fetchPersonalLeadFlags(signal),
    enabled: Boolean(workspaceSession?.organizationId && workspaceSession.userId),
    staleTime: 60_000,
  });
  const personalFlags = personalLeadPreferences.data ?? emptyPersonalLeadFlags;
  useEffect(() => {
    let cancelled = false;
    if (!savedFilterStorageKey) return;
    void loadSavedLeadFilters(savedFilterStorageKey)
      .then((filters) => {
        if (!cancelled) {
          setSavedFilters(filters);
          setSavedFiltersLoadedKey(savedFilterStorageKey);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setSavedFilters([]);
          setSavedFiltersLoadedKey(savedFilterStorageKey);
          toast.add({
            type: 'error',
            title: 'Saved filters unavailable',
            description: 'Your saved filters could not be loaded. Please refresh and try again.',
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [savedFilterStorageKey]);
  const applyPersonalFlag = (
    current: PersonalLeadFlags,
    leadId: string,
    next: PersonalLeadFlag,
  ): PersonalLeadFlags => {
    if (!next.pinned && !next.starred) {
      const remaining = { ...current };
      delete remaining[leadId];
      return remaining;
    }
    return { ...current, [leadId]: next };
  };

  const personalLeadFlagMutation = useMutation({
    meta: { toast: false },
    mutationFn: ({
      leadId,
      flag,
      active,
    }: {
      leadId: string;
      flag: PersonalLeadToggle;
      active: boolean;
    }) => {
      const current = personalFlags[leadId] ?? { pinned: false, starred: false, pinnedAt: null };
      return setPersonalLeadPreference({
        leadId,
        pinned: flag === 'pinned' ? active : current.pinned,
        starred: flag === 'starred' ? active : current.starred,
      });
    },
    // Reorder on click rather than after the round trip; the server reply below
    // replaces this with the authoritative pinned_at.
    onMutate: async ({ leadId, flag, active }) => {
      await queryClient.cancelQueries({ queryKey: personalPreferenceKey });
      const snapshot = queryClient.getQueryData<PersonalLeadFlags>(personalPreferenceKey);
      const current = snapshot?.[leadId] ?? { pinned: false, starred: false, pinnedAt: null };
      const pinned = flag === 'pinned' ? active : current.pinned;
      queryClient.setQueryData<PersonalLeadFlags>(personalPreferenceKey, (existing = {}) =>
        applyPersonalFlag(existing, leadId, {
          pinned,
          starred: flag === 'starred' ? active : current.starred,
          pinnedAt: pinned
            ? flag === 'pinned' && active
              ? new Date().toISOString()
              : current.pinnedAt
            : null,
        }),
      );
      return { snapshot };
    },
    onError: (error, _variables, context) => {
      if (context?.snapshot) {
        queryClient.setQueryData<PersonalLeadFlags>(personalPreferenceKey, context.snapshot);
      }
      const message =
        typeof error === 'object' && error !== null && 'message' in error
          ? String((error as { message?: unknown }).message ?? '')
          : '';
      const limitReached = message.includes('LEAD_PIN_LIMIT_REACHED')
        ? {
            title: 'Pin limit reached',
            description: 'You can pin up to 5 leads. Unpin one to pin another.',
          }
        : message.includes('LEAD_STAR_LIMIT_REACHED')
          ? {
              title: 'Star limit reached',
              description: 'You can star up to 10 leads. Unstar one to star another.',
            }
          : { title: 'That lead could not be updated', description: 'Please try again.' };
      toast.add({ ...limitReached, type: 'error', priority: 'high' });
    },
    onSuccess: (nextFlags) => {
      queryClient.setQueryData<PersonalLeadFlags>(personalPreferenceKey, (current = {}) =>
        applyPersonalFlag(current, nextFlags.leadId, {
          pinned: nextFlags.pinned,
          starred: nextFlags.starred,
          pinnedAt: nextFlags.pinnedAt,
        }),
      );
      // Pins float to the top of the whole result set server-side, so the page
      // that is currently rendered has to be refetched to pull them forward.
      salesConsultantCache.invalidate('lead.preference.changed');
      // Starring is now counted server-side, so the badge is a cached value that
      // goes stale the moment a star is toggled unless the counters refetch too.
      void queryClient.invalidateQueries({ queryKey: ['lead-workspace', ...queryScope] });
      void queryClient.invalidateQueries({ queryKey: ['lead-workspace-meta', ...queryScope] });
    },
  });
  const metaQuery = useMemo(() => toLeadMetaQuery(requestQuery), [requestQuery]);
  const records = useQuery({
    queryKey: ['lead-workspace', ...queryScope, requestQuery],
    retry: retryRpcRead,
    queryFn: ({ signal }) => fetchLeadWorkspaceRecords(requestQuery, signal),
    placeholderData: keepPreviousData,
  });
  // Keyed without page, pageSize or sort, so paging reuses this entry outright.
  const meta = useQuery({
    queryKey: ['lead-workspace-meta', ...queryScope, metaQuery],
    retry: retryRpcRead,
    queryFn: ({ signal }) => fetchLeadWorkspaceMeta(metaQuery, signal),
    placeholderData: keepPreviousData,
  });
  const workspace = {
    data: records.data && meta.data ? { ...records.data, ...meta.data } : undefined,
    isPending: records.isPending || meta.isPending,
    isError: records.isError || meta.isError,
    error: records.error ?? meta.error,
    isFetching: records.isFetching || meta.isFetching,
    refetch: () => Promise.all([records.refetch(), meta.refetch()]),
  };
  const legacyPermissions = useQuery({
    queryKey: ['lead-workspace-permissions', ...queryScope, role],
    queryFn: fetchLeadWorkspacePermissions,
    enabled: !useWorkspaceBootstrap,
    staleTime: 60_000,
  });
  const permissions = bootstrapPermissions ?? legacyPermissions.data;

  const replaceLeadWorkspaceUrl = (nextQuery: LeadQuery, nextPersonalView = personalView) => {
    const params = new URLSearchParams(toLeadQueryString(nextQuery));
    // `toLeadQueryString` normally omits the default `all` value. Sales My
    // Leads has a deliberate first-load default (New / Pending), however, so
    // dropping an explicit All selection during a search made the defaulting
    // effect run again and hid contacted, follow-up and later-stage leads.
    if (role === 'sales-consultant' && slug === 'my-leads' && nextQuery.status === 'all') {
      params.set('status', 'all');
    }
    if (nextPersonalView !== 'all') params.set('personal', nextPersonalView);
    replaceQueryString(pathname, params.toString());
  };
  const clearFocusedLead = useCallback(() => {
    if (!focusLeadId) return;
    const nextParams = new URLSearchParams(searchParams.toString());
    nextParams.delete('focus');
    const nextQueryString = nextParams.toString();
    router.replace(nextQueryString ? `${pathname}?${nextQueryString}` : pathname, {
      scroll: false,
    });
  }, [focusLeadId, pathname, router, searchParams]);
  useEffect(() => {
    const isSalesMyLeads = role === 'sales-consultant' && slug === 'my-leads';
    if (
      !isSalesMyLeads ||
      searchParams.has('status') ||
      personalView !== 'all' ||
      salesMyLeadsDefaultApplied.current ||
      !workspace.data
    )
      return;

    salesMyLeadsDefaultApplied.current = true;
    const updated = {
      ...query,
      status: getSalesMyLeadsDefaultStatus(
        workspace.data.kpis.sales_new_today,
        workspace.data.kpis.sales_pending,
      ),
      page: 1,
    };
    setQuery(updated);
    const params = new URLSearchParams(toLeadQueryString(updated));
    // Quick add reaches this page with `action=create`. The Sales Consultant
    // default-filter pass runs as soon as the first workspace query resolves;
    // dropping that unrelated param here closes the controlled dialog again.
    if (createRequested) params.set('action', 'create');
    replaceQueryString(pathname, params.toString());
  }, [createRequested, pathname, personalView, query, role, searchParams, slug, workspace.data]);
  const onQueryChange = (next: Partial<LeadQuery>) => {
    const updated = { ...query, ...next };
    setQuery(updated);
    replaceLeadWorkspaceUrl(updated);
  };
  const saveCurrentLeadFilter = useCallback(
    async (name: string, filters: SavedLeadFilterValues) => {
      if (!savedFilterStorageKey) throw new Error('SAVED_LEAD_FILTERS_UNAVAILABLE');
      if (savedFilters.length >= MAX_SAVED_LEAD_FILTERS)
        throw new Error('SAVED_LEAD_FILTER_LIMIT_REACHED');
      const next: SavedLeadFilter[] = [
        ...savedFilters,
        {
          id: globalThis.crypto.randomUUID(),
          name: name.trim().slice(0, 40),
          filters,
          createdAt: new Date().toISOString(),
        },
      ];
      setSavedFilters(next);
      try {
        await saveSavedLeadFilters(savedFilterStorageKey, next);
      } catch (error) {
        setSavedFilters(savedFilters);
        throw error;
      }
    },
    [savedFilterStorageKey, savedFilters],
  );
  const removeSavedLeadFilter = useCallback(
    async (id: string) => {
      if (!savedFilterStorageKey) throw new Error('SAVED_LEAD_FILTERS_UNAVAILABLE');
      const next = savedFilters.filter((filter) => filter.id !== id);
      setSavedFilters(next);
      try {
        await saveSavedLeadFilters(savedFilterStorageKey, next);
      } catch (error) {
        setSavedFilters(savedFilters);
        throw error;
      }
    },
    [savedFilterStorageKey, savedFilters],
  );
  const onStatusChange = (status: LeadStatusFilter) => {
    const updated = { ...query, status, page: 1 };
    setQuery(updated);
    setPersonalView('all');
    replaceLeadWorkspaceUrl(updated, 'all');
  };
  const onPersonalViewChange = (view: PersonalLeadView) => {
    const updated: LeadQuery = {
      ...query,
      status: view === 'starred' ? 'starred' : 'all',
      page: 1,
    };
    setQuery(updated);
    setPersonalView(view);
    replaceLeadWorkspaceUrl(updated, view);
  };
  const onPersonalFlagChange = (leadId: string, flag: PersonalLeadToggle, active: boolean) => {
    if (!workspaceSession?.organizationId || !workspaceSession.userId) return;
    personalLeadFlagMutation.mutate({ leadId, flag, active });
  };
  const invalidate = useCallback(async () => {
    // A list request that started before the mutation committed can settle
    // after this invalidation and be cached as fresh, pinning pre-mutation rows
    // (e.g. no follow-up) on another tab for the whole stale time. Cancel any
    // in-flight lead request first so only post-mutation responses are kept.
    await Promise.all([
      queryClient.cancelQueries({ queryKey: ['lead-workspace', ...queryScope] }),
      queryClient.cancelQueries({ queryKey: ['lead-workspace-meta', ...queryScope] }),
    ]);
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['lead-workspace', ...queryScope] }),
      queryClient.invalidateQueries({ queryKey: ['lead-workspace-meta', ...queryScope] }),
      queryClient.invalidateQueries({
        queryKey: ['lead-phone-history', workspaceSession?.organizationId],
      }),
    ]);
  }, [queryClient, queryScope, workspaceSession?.organizationId]);
  const personalPreferencesFailed = personalLeadPreferences.isError;
  useEffect(() => {
    if (!personalPreferencesFailed) return;
    toast.add({
      type: 'error',
      priority: 'high',
      title: 'Pins and stars unavailable',
      description:
        'Your personal pin and star list could not be loaded. No lead data was changed. Refresh and try again.',
    });
  }, [personalPreferencesFailed]);

  // Temperature is a single audited field, so it changes on click: the badge is
  // updated in every cached page, rolled back if the write is refused, and the
  // lists and counters are refetched once the server has answered.
  const temperatureMutation = useMutation({
    meta: { toast: false },
    mutationFn: ({
      lead,
      temperature,
    }: {
      lead: LeadRecord;
      temperature: (typeof temperatureOptions)[number];
    }) =>
      updateLead({
        leadId: lead.id,
        expectedUpdatedAt: lead.updated_at,
        patch: { temperature },
        reason: `Temperature set to ${temperature} from the lead list`,
      }),
    onMutate: async ({ lead, temperature }) => {
      const listKey = ['lead-workspace', ...queryScope];
      await queryClient.cancelQueries({ queryKey: listKey });
      const snapshots = queryClient.getQueriesData<LeadWorkspaceRecords>({ queryKey: listKey });
      queryClient.setQueriesData<LeadWorkspaceRecords>({ queryKey: listKey }, (current) =>
        current?.records
          ? {
              ...current,
              records: current.records.map((record) =>
                record.id === lead.id ? { ...record, temperature } : record,
              ),
            }
          : current,
      );
      return { snapshots };
    },
    onError: (error, _input, context) => {
      context?.snapshots.forEach(([key, data]) => queryClient.setQueryData(key, data));
      toast.add({
        type: 'error',
        priority: 'high',
        title: 'Temperature was not changed',
        description: isLeadVersionConflict(error)
          ? 'Someone updated this lead just now. The list has been refreshed; try again.'
          : 'Please try again.',
      });
    },
    onSettled: (_result, _error, input) => {
      salesConsultantCache.invalidate('lead.updated', { leadId: input.lead.id });
      return invalidate();
    },
  });
  const salesContactMutation = useMutation({
    // Silent on success: this follows a call or message the user just placed,
    // so a second "Saved successfully" only competes with the real feedback.
    meta: { toast: false },
    mutationFn: recordSalesLeadContact,
    onSuccess: async (_result, input) => {
      salesConsultantCache.invalidate('lead.updated', { leadId: input.leadId });
      // Recording contact moves the lead from Pending to Contacted, so both the
      // rows and the counters are stale the moment this returns. Cancel an
      // older in-flight list request first: otherwise React Query can settle
      // that pre-contact response after this mutation and briefly put New back
      // on screen.
      await Promise.all([
        queryClient.cancelQueries({ queryKey: ['lead-workspace', ...queryScope] }),
        queryClient.cancelQueries({ queryKey: ['lead-workspace-meta', ...queryScope] }),
      ]);
      await invalidate();
    },
  });

  // Pressing Call or WhatsApp is the Telecaller's first contact: it moves the
  // lead out of the New/Pending queue into Contacted, so the tabs and the row
  // both have to be refetched.
  const intakeContactMutation = useMutation({
    // Silent on success, for the same reason as salesContactMutation.
    meta: { toast: false },
    mutationFn: recordTelecallerLeadContact,
    onSuccess: async (result) => {
      // First contact wins the customer: another telecaller's untouched leads
      // on this mobile just moved here. Say so, or they appear unannounced.
      const takenOver = result.taken_over_lead_ids?.length ?? 0;
      if (takenOver)
        toast.add({
          title: `Also took over ${takenOver} ${takenOver === 1 ? 'lead' : 'leads'} on this number`,
          description:
            'You contacted this customer first, so their other new enquiries are now yours.',
        });
      await Promise.all([
        queryClient.cancelQueries({ queryKey: ['lead-workspace', ...queryScope] }),
        queryClient.cancelQueries({ queryKey: ['lead-workspace-meta', ...queryScope] }),
      ]);
      await invalidate();
    },
    onError: () => {
      toast.add({
        type: 'error',
        priority: 'high',
        title: 'Contact was not recorded',
        description:
          'The call or message still went out, but this lead was not marked as contacted. Refresh and mark it from the lead row.',
      });
    },
  });

  const leadWhatsAppMutation = useMutation({
    meta: { toast: false },
    mutationFn: ({ lead, channel }: { lead: LeadRecord; channel: LeadWhatsAppChannel }) =>
      openLeadWhatsAppConversation({ leadId: lead.id, channel }),
    onSuccess: (conversation, { lead }) => {
      // My WhatsApp and Official WhatsApp open the chat in the Inbox (product decision
      // 2026-11-28), not the lead's Customer 360. A role without an Inbox keeps the
      // lead's Conversations tab.
      if (roleHasNavigationSlug(role, 'messages')) {
        const params = new URLSearchParams({
          channel: conversation.channel,
          conversation: conversation.conversation_id,
          lead: lead.id,
        });
        router.push(`/${role}/messages?${params.toString()}`);
        return;
      }
      const params = new URLSearchParams({
        tab: 'messages',
        channel: conversation.channel,
        conversation: conversation.conversation_id,
      });
      router.push(`${leadDetailHref(role, lead.id)}?${params.toString()}`);
    },
    onError: (error) =>
      toast.add({
        type: 'error',
        priority: 'high',
        title: 'WhatsApp is unavailable',
        description: leadWhatsAppErrorMessage(error),
      }),
  });

  if (workspace.isPending) return <LeadWorkspaceSkeleton />;
  // A failed background refresh keeps the rows on screen with a notice; the
  // full error state is only for a page that never loaded.
  if (
    (workspace.isError && !workspace.data) ||
    (!useWorkspaceBootstrap && legacyPermissions.isError)
  ) {
    // A timed-out or cancelled read recovers on retry; it is not a session or
    // migration problem, so it must not be reported as one.
    const slowRead =
      !legacyPermissions.isError && isTransientSupabaseError(workspace.error ?? undefined);
    return (
      <PageShell>
        <PageHeader spec={{ ...spec, primaryAction: undefined }} />
        <ErrorState
          title={slowRead ? 'Leads are taking longer than usual' : 'Leads are not available yet'}
          description={
            slowRead
              ? 'The server did not answer in time. Nothing was lost; try again in a moment.'
              : 'Your session, database access, or the required lead workspace migration needs attention.'
          }
          reference="GDM-LEADS-QUERY"
          retrying={workspace.isFetching}
          onRetry={() => {
            void workspace.refetch();
            if (!useWorkspaceBootstrap) void legacyPermissions.refetch();
          }}
        />
      </PageShell>
    );
  }
  if (!workspace.data) return null;

  return (
    <PageShell>
      <RefreshFailedNotice
        show={workspace.isError}
        retrying={workspace.isFetching}
        onRetry={() => void workspace.refetch()}
      />
      <PageHeader
        spec={{ ...spec, primaryAction: undefined }}
        description={
          slug === 'lost-leads'
            ? 'Leads closed as lost in your scope: why they were lost and which can be recovered.'
            : role === 'team-manager'
              ? 'View and manage leads assigned to your team, including ownership and follow-up progress.'
              : role === 'showroom-manager' || role === 'gm-sales'
                ? 'Leads across your showroom scope: owner, stage and next follow-up.'
                : 'View and manage your leads, track progress and take timely actions.'
        }
        actions={
          <>
            {role === 'telecaller' ? <AutoCallToggle /> : null}
            {!spec.readOnly && permissions?.canCreate && slug !== 'lost-leads' ? (
              <>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button>
                      <UserRoundPlus className="size-4" /> Add lead
                      <ChevronDown className="size-4 opacity-80" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="min-w-48">
                    <DropdownMenuItem onSelect={() => setCreateOpen(true)}>
                      <UserRoundPlus className="size-4" /> Add one lead
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setBulkImportOpen(true)}>
                      <FileUp className="size-4" /> Import CSV
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </>
            ) : null}
          </>
        }
      />
      {slug === 'lost-leads' ? <LostLeadSummary /> : null}
      {showMyLeadsSummary ? (
        <section aria-label="My Leads summary">
          <div
            id="my-leads-summary-kpis"
            hidden={!salesLeadMetricsOpen}
            className={cn('grid gap-2.5', kpiGridColumns(6))}
          >
            {leadMetricCards(role, workspace.data.kpis).map((card) => (
              <FilterMetricCard
                key={card.status}
                card={card}
                active={personalView === 'all' && query.status === card.status}
                onSelect={() => onStatusChange(card.status)}
              />
            ))}
          </div>
        </section>
      ) : null}
      <LeadStatusTabs
        data={workspace.data}
        query={query}
        role={role}
        personalView={personalView}
        onStatusChange={onStatusChange}
        onPersonalViewChange={onPersonalViewChange}
        summaryOpen={showMyLeadsSummary ? salesLeadMetricsOpen : undefined}
        onSummaryToggle={
          showMyLeadsSummary ? () => setSalesLeadMetricsOpen((open) => !open) : undefined
        }
      />
      <LeadTable
        role={role}
        data={workspace.data}
        query={query}
        personalFlags={personalFlags}
        personalView={personalView}
        personalFlagsPending={personalLeadFlagMutation.isPending}
        savedFilters={savedFilters}
        savedFiltersLoading={savedFiltersLoading}
        savedFiltersAvailable={Boolean(savedFilterStorageKey)}
        onQueryChange={onQueryChange}
        onPersonalFlagChange={onPersonalFlagChange}
        onSaveSavedFilter={saveCurrentLeadFilter}
        onRemoveSavedFilter={removeSavedLeadFilter}
        canAssign={
          !spec.readOnly &&
          (role === 'team-manager' || role === 'showroom-manager') &&
          Boolean(permissions?.canAssign)
        }
        canUpdate={!spec.readOnly && Boolean(permissions?.canUpdate)}
        canScheduleFollowups={!spec.readOnly && Boolean(permissions?.canCreateFollowup)}
        canCreateTasks={
          !spec.readOnly &&
          Boolean(permissions?.canCreateTask) &&
          roleHasNavigationSlug(role, 'tasks')
        }
        canScheduleAppointments={
          role !== 'telecaller' && !spec.readOnly && Boolean(permissions?.canCreateAppointment)
        }
        canScheduleTestDrives={
          !spec.readOnly &&
          Boolean(permissions?.canManageTestDrive) &&
          roleHasNavigationSlug(role, 'test-drives')
        }
        canLinkCustomer={!spec.readOnly && Boolean(permissions?.canLinkCustomer)}
        canTransferToSales={
          !spec.readOnly && role === 'telecaller' && Boolean(permissions?.canUpdate)
        }
        canCancelSalesHandoff={
          !spec.readOnly && role === 'telecaller' && Boolean(permissions?.canUpdate)
        }
        canRequestDuplicateDeletion={
          !spec.readOnly &&
          (role === 'telecaller' || role === 'sales-consultant') &&
          Boolean(permissions?.canUpdate)
        }
        focusLeadId={focusLeadId}
        onFocusConsumed={clearFocusedLead}
        isFetching={workspace.isFetching}
        onAssign={setAssignmentLead}
        onEdit={(lead, preset) => setEditingLead({ lead, preset })}
        onTemperatureChange={(lead, temperature) =>
          temperatureMutation.mutate({ lead, temperature })
        }
        pendingTemperatureLeadId={
          temperatureMutation.isPending ? (temperatureMutation.variables?.lead.id ?? null) : null
        }
        onScheduleFollowup={(lead, reason) => setFollowupShortcut({ lead, reason })}
        onScheduleAppointment={(lead, type) => setAppointmentShortcut({ lead, type })}
        onMatchCustomer={(lead) => {
          setCallAfterCustomerMatch(false);
          setMatchingLead(lead);
        }}
        onSalesContact={(lead, channel) =>
          salesContactMutation.mutate({ leadId: lead.id, channel })
        }
        onIntakeContact={(lead, channel) => {
          if (lead.lifecycle_status === 'Lost' || lead.lifecycle_status === 'Transferred to Sales')
            return;
          intakeContactMutation.mutate({ leadId: lead.id, channel });
        }}
        canProviderCall={
          // Where the built-in voice server runs, its dial button takes this place.
          !voiceCallingEnabled &&
          !spec.readOnly &&
          Boolean(workspaceSession?.organizationId) &&
          hasWorkspacePermission(workspaceSession, 'call.create')
        }
        onProviderCall={(lead) => {
          if (lead.customer_id) {
            setProviderCallLead(lead);
          } else {
            setCallAfterCustomerMatch(true);
            setMatchingLead(lead);
          }
        }}
        canProviderWhatsApp={
          !spec.readOnly &&
          Boolean(workspaceSession?.organizationId) &&
          hasWorkspacePermission(workspaceSession, 'message.view') &&
          hasWorkspacePermission(workspaceSession, 'message.send')
        }
        onProviderWhatsApp={(lead, channel) => leadWhatsAppMutation.mutate({ lead, channel })}
        pendingWhatsAppLeadId={
          leadWhatsAppMutation.isPending ? (leadWhatsAppMutation.variables?.lead.id ?? null) : null
        }
        onTransferToSales={setHandoffLead}
        onCancelSalesHandoff={setHandoffCancellationLead}
        onRequestDuplicateDeletion={setDuplicateDeletionLead}
        canAskReview={!spec.readOnly && (role === 'telecaller' || role === 'sales-consultant')}
        onAskReview={(lead) =>
          setReviewTarget({
            leadId: lead.id,
            customerName: lead.customer_name,
            phone: lead.phone,
          })
        }
        canAskValuation={!spec.readOnly && roleHasNavigationSlug(role, 'exchange')}
        onAskValuation={setValuationLead}
        onPendingFollowup={setPendingFollowup}
      />
      {workspaceSession?.organizationId && providerCallLead?.customer_id ? (
        <CustomerTelecmiCallDialog
          key={providerCallLead.id}
          open
          onOpenChange={(open) => !open && setProviderCallLead(null)}
          organizationId={workspaceSession.organizationId}
          customerId={providerCallLead.customer_id}
          leadId={providerCallLead.id}
          customerName={providerCallLead.customer_name}
          customerPhone={providerCallLead.phone}
          onStarted={() => {
            // A dealership call is a contact attempt exactly like the handset
            // dialer, so it advances the lead through the same workflow.
            const lead = providerCallLead;
            if (role === 'telecaller') {
              if (
                lead.lifecycle_status !== 'Lost' &&
                lead.lifecycle_status !== 'Transferred to Sales'
              )
                intakeContactMutation.mutate({ leadId: lead.id, channel: 'CALL' });
            } else {
              salesContactMutation.mutate({ leadId: lead.id, channel: 'CALL' });
            }
            void queryClient.invalidateQueries({ queryKey: ['lead-activity'] });
          }}
        />
      ) : null}
      <PendingFollowupDialog
        request={pendingFollowup}
        onOpenChange={(open) => !open && setPendingFollowup(null)}
        onResolved={(resume) => {
          setPendingFollowup(null);
          void invalidate();
          resume();
        }}
      />
      {permissions?.canCreate && (
        <>
          <LeadCreateDialog
            organizationId={permissions.organizationId}
            open={createDialogOpen}
            onOpenChange={(open) => (open ? setCreateOpen(true) : closeCreateDialog())}
            onCreated={invalidate}
          />
          {role === 'telecaller' ? (
            <LeadBulkImportDialog
              organizationId={permissions.organizationId}
              open={bulkImportOpen}
              onOpenChange={setBulkImportOpen}
              onImported={invalidate}
            />
          ) : (
            <LeadBulkImportDialog
              organizationId={permissions.organizationId}
              open={bulkImportOpen}
              onOpenChange={setBulkImportOpen}
              onImported={invalidate}
            />
          )}
        </>
      )}
      <SalesHandoffDialog
        key={`handoff-${handoffLead?.id ?? 'none'}`}
        lead={handoffLead}
        open={Boolean(handoffLead)}
        onOpenChange={(open) => !open && setHandoffLead(null)}
        onTransferred={() => {
          setHandoffLead(null);
          void invalidate();
        }}
      />
      <SalesHandoffCancellationDialog
        key={`handoff-cancellation-${handoffCancellationLead?.id ?? 'none'}`}
        lead={handoffCancellationLead}
        open={Boolean(handoffCancellationLead)}
        onOpenChange={(open) => !open && setHandoffCancellationLead(null)}
        onCancelled={() => {
          setHandoffCancellationLead(null);
          void invalidate();
        }}
      />
      <LeadAssignmentDialog
        key={`assignment-${assignmentLead?.id ?? 'none'}`}
        lead={assignmentLead}
        open={Boolean(assignmentLead)}
        onOpenChange={(open) => !open && setAssignmentLead(null)}
        onAssigned={invalidate}
      />
      <LeadEditDialog
        key={`edit-${editingLead?.lead.id ?? 'none'}-${editingLead?.preset?.lifecycleStatus ?? 'none'}-${editingLead?.preset?.temperature ?? 'none'}`}
        lead={editingLead?.lead ?? null}
        role={role}
        preset={editingLead?.preset}
        open={Boolean(editingLead)}
        onOpenChange={(open) => !open && setEditingLead(null)}
        onUpdated={invalidate}
      />
      <WorkCreateDialog
        key={`lead-followup-${followupShortcut?.lead.id ?? 'none'}-${followupShortcut?.reason ?? 'none'}`}
        kind="followups"
        open={Boolean(followupShortcut)}
        onOpenChange={(open) => !open && setFollowupShortcut(null)}
        initialFollowupReason={followupShortcut?.reason}
        lockInitialEntity
        initialEntity={
          followupShortcut
            ? {
                leadId: followupShortcut.lead.id,
                customerId: followupShortcut.lead.customer_id,
                branchId: followupShortcut.lead.branch_id,
                teamId: followupShortcut.lead.team_id,
                assignedUserId: followupShortcut.lead.assigned_user_id,
                assignedUserName: followupShortcut.lead.assigned_user_name,
                customerName: followupShortcut.lead.customer_name,
                phone: followupShortcut.lead.phone,
                interestedModel: followupShortcut.lead.interested_model,
                search: followupShortcut.lead.phone,
                label: `${followupShortcut.lead.customer_name} · ${followupShortcut.lead.phone}`,
              }
            : undefined
        }
        onCreated={async () => {
          if (role === 'sales-consultant' && followupShortcut)
            salesContactMutation.mutate({
              leadId: followupShortcut.lead.id,
              channel: 'FOLLOWUP',
            });
          await invalidate();
        }}
      />
      <WorkCreateDialog
        key={`lead-appointment-${appointmentShortcut?.lead.id ?? 'none'}-${appointmentShortcut?.type ?? 'none'}`}
        kind="appointments"
        open={Boolean(appointmentShortcut)}
        onOpenChange={(open) => !open && setAppointmentShortcut(null)}
        initialAppointmentType={appointmentShortcut?.type}
        lockInitialEntity
        initialEntity={
          appointmentShortcut
            ? {
                leadId: appointmentShortcut.lead.id,
                customerId: appointmentShortcut.lead.customer_id,
                branchId: appointmentShortcut.lead.branch_id,
                teamId: appointmentShortcut.lead.team_id,
                assignedUserId: appointmentShortcut.lead.assigned_user_id,
                assignedUserName: appointmentShortcut.lead.assigned_user_name,
                customerName: appointmentShortcut.lead.customer_name,
                phone: appointmentShortcut.lead.phone,
                interestedModel: appointmentShortcut.lead.interested_model,
                search: appointmentShortcut.lead.phone,
                label: `${appointmentShortcut.lead.customer_name} · ${appointmentShortcut.lead.phone}`,
              }
            : undefined
        }
        onCreated={async () => {
          if (role === 'sales-consultant' && appointmentShortcut)
            salesContactMutation.mutate({
              leadId: appointmentShortcut.lead.id,
              channel: 'APPOINTMENT',
            });
          await invalidate();
        }}
      />
      <CustomerMatchDialog
        key={`customer-match-${matchingLead?.id ?? 'none'}`}
        lead={matchingLead as MatchableLead | null}
        open={Boolean(matchingLead)}
        canCreate={Boolean(permissions?.canCreateCustomer)}
        onOpenChange={(open) => {
          if (!open) {
            setMatchingLead(null);
            setCallAfterCustomerMatch(false);
          }
        }}
        onResolved={(customerId) => {
          void invalidate();
          void queryClient.invalidateQueries({
            queryKey: ['customer-workspace', ...queryScope],
          });
          if (callAfterCustomerMatch && matchingLead) {
            setProviderCallLead({ ...matchingLead, customer_id: customerId });
          } else {
            router.push(`/${role}/customers/${customerId}`);
          }
        }}
      />
      <DuplicateLeadDeletionRequestDialog
        key={`duplicate-delete-${duplicateDeletionLead?.id ?? 'none'}`}
        lead={duplicateDeletionLead}
        open={Boolean(duplicateDeletionLead)}
        onOpenChange={(open) => !open && setDuplicateDeletionLead(null)}
      />
      {reviewTarget ? (
        <SendReviewRequestDialog
          key={reviewTarget.leadId}
          open
          target={reviewTarget}
          onOpenChange={(open) => !open && setReviewTarget(null)}
        />
      ) : null}
      {valuationLead ? (
        <ExchangeRequestDialog
          key={valuationLead.id}
          leadId={valuationLead.id}
          customerLabel={valuationLead.customer_name}
          onClose={() => setValuationLead(null)}
        />
      ) : null}
    </PageShell>
  );
}

/** Newest first on the first click, then oldest first, for a date column. */
const dateSortKeys = {
  created_at: { desc: 'created:desc', asc: 'created:asc' },
  updated_at: { desc: 'activity:desc', asc: 'updated:asc' },
} as const satisfies Record<string, { desc: LeadSort; asc: LeadSort }>;
