import type { LeadWorkState } from '@/lib/domain';
import { isVersionConflictCode } from '../../lib/supabase/version-conflict';

export const leadPageSizes = [25, 50, 100] as const;
export type LeadPageSize = (typeof leadPageSizes)[number];

export const leadStatusFilters = [
  'all',
  'hot',
  'warm',
  'cold',
  'follow-up',
  'test-drive',
  'quotation',
  'booking',
  'new',
  'contacted',
  'qualified',
  'appointment-scheduled',
  'transferred-to-sales',
  'lost',
  'new-today',
  'pending',
  'sla-risk',
  'sales-new',
  'sales-pending',
  'sales-contacted',
  'starred',
] as const;
export type LeadStatusFilter = (typeof leadStatusFilters)[number];

export const leadStageFilters = [
  'all',
  'New',
  'Contacted',
  'Qualified',
  'Appointment Scheduled',
  'Transferred to Sales',
  'Lost',
  'Test Drive',
  'Quotation',
  'Booking',
] as const;
export type LeadStageFilter = (typeof leadStageFilters)[number];

export const leadTemperatureFilters = ['all', 'HOT', 'WARM', 'COLD', 'DORMANT'] as const;
export type LeadTemperatureFilter = (typeof leadTemperatureFilters)[number];

/** Who the lead is registered to. A company buying ten cars is ten COMPANY leads. */
export const leadBuyerTypeFilters = ['all', 'INDIVIDUAL', 'COMPANY'] as const;
export type LeadBuyerTypeFilter = (typeof leadBuyerTypeFilters)[number];
export const leadBuyerTypeLabels: Record<Exclude<LeadBuyerTypeFilter, 'all'>, string> = {
  INDIVIDUAL: 'Individual',
  COMPANY: 'Company',
};

export const leadSortOptions = {
  'updated:desc': { column: 'updated_at', ascending: false },
  'updated:asc': { column: 'updated_at', ascending: true },
  // Latest activity first with no overdue block: the Last activity header. The
  // server's updated:desc is this plain order; the default updated:desc above is
  // turned into the overdue-first sort by resolveLeadSort.
  'activity:desc': { column: 'updated_at', ascending: false },
  'created:desc': { column: 'created_at', ascending: false },
  'created:asc': { column: 'created_at', ascending: true },
  'customer:asc': { column: 'customer_name', ascending: true },
  'customer:desc': { column: 'customer_name', ascending: false },
  'followup:asc': { column: 'next_followup_at', ascending: true },
  'followup:desc': { column: 'next_followup_at', ascending: false },
  // Overdue follow-ups first, by due time; every other lead by latest activity.
  'overdue:asc': { column: 'next_followup_at', ascending: true },
  'overdue:desc': { column: 'next_followup_at', ascending: false },
} as const;
export type LeadSort = keyof typeof leadSortOptions;

/** `owner` in the URL for leads that are with nobody yet. */
export const LEAD_OWNER_NOBODY = 'none';

export type LeadQuery = {
  page: number;
  pageSize: LeadPageSize;
  search: string;
  status: LeadStatusFilter;
  model: string;
  source: string;
  stage: LeadStageFilter;
  temperature: LeadTemperatureFilter;
  buyerType: LeadBuyerTypeFilter;
  followupFrom: string;
  followupTo: string;
  createdFrom: string;
  createdTo: string;
  /** Manager filters: a showroom, a team, and a person or `LEAD_OWNER_NOBODY`. */
  branch: string;
  team: string;
  owner: string;
  sort: LeadSort;
};

export const defaultLeadQuery: LeadQuery = {
  page: 1,
  pageSize: 25,
  search: '',
  status: 'all',
  model: '',
  source: '',
  stage: 'all',
  temperature: 'all',
  buyerType: 'all',
  followupFrom: '',
  followupTo: '',
  createdFrom: '',
  createdTo: '',
  branch: '',
  team: '',
  owner: '',
  sort: 'updated:desc',
};

const lifecycleFilters = {
  new: 'New',
  contacted: 'Contacted',
  qualified: 'Qualified',
  'appointment-scheduled': 'Appointment Scheduled',
  'transferred-to-sales': 'Transferred to Sales',
  lost: 'Lost',
} as const;

const workStateFilters = {
  'new-today': 'NEW_TODAY',
  pending: 'PENDING',
  'sla-risk': 'SLA_RISK',
} as const satisfies Record<string, LeadWorkState>;

export function getLeadStatusConstraint(
  status: LeadStatusFilter,
):
  | { column: 'lifecycle_status'; value: (typeof lifecycleFilters)[keyof typeof lifecycleFilters] }
  | { column: 'work_state'; value: LeadWorkState }
  | undefined {
  if (status in lifecycleFilters)
    return {
      column: 'lifecycle_status',
      value: lifecycleFilters[status as keyof typeof lifecycleFilters],
    };
  if (status in workStateFilters)
    return {
      column: 'work_state',
      value: workStateFilters[status as keyof typeof workStateFilters],
    };
  return undefined;
}

/** An id from the URL or a saved filter; anything else means no filter. */
export function leadPersonFilter(value: unknown) {
  return typeof value === 'string' && isUuid(value) ? value : '';
}

export function parseLeadQuery(
  params: URLSearchParams,
  fallbackStatus: LeadStatusFilter = 'all',
): LeadQuery {
  const page = Number.parseInt(params.get('page') ?? '', 10);
  const pageSize = Number.parseInt(params.get('pageSize') ?? '', 10);
  const status = params.get('status');
  const sort = params.get('sort');

  return {
    page: Number.isSafeInteger(page) && page > 0 ? page : 1,
    pageSize: leadPageSizes.includes(pageSize as LeadPageSize) ? (pageSize as LeadPageSize) : 25,
    search: (params.get('q') ?? '').trim().slice(0, 160),
    status: leadStatusFilters.includes(status as LeadStatusFilter)
      ? (status as LeadStatusFilter)
      : fallbackStatus,
    model: (params.get('model') ?? '').trim().slice(0, 160),
    source: (params.get('source') ?? '').trim().slice(0, 100),
    stage: leadStageFilters.includes(params.get('stage') as LeadStageFilter)
      ? (params.get('stage') as LeadStageFilter)
      : 'all',
    temperature: leadTemperatureFilters.includes(params.get('temperature') as LeadTemperatureFilter)
      ? (params.get('temperature') as LeadTemperatureFilter)
      : 'all',
    buyerType: leadBuyerTypeFilters.includes(params.get('buyer') as LeadBuyerTypeFilter)
      ? (params.get('buyer') as LeadBuyerTypeFilter)
      : 'all',
    followupFrom: (params.get('followupFrom') ?? '').slice(0, 10),
    followupTo: (params.get('followupTo') ?? '').slice(0, 10),
    createdFrom: (params.get('createdFrom') ?? '').slice(0, 10),
    createdTo: (params.get('createdTo') ?? '').slice(0, 10),
    branch: leadPersonFilter(params.get('branch')),
    team: leadPersonFilter(params.get('team')),
    owner:
      params.get('owner') === LEAD_OWNER_NOBODY
        ? LEAD_OWNER_NOBODY
        : leadPersonFilter(params.get('owner')),
    sort: Object.hasOwn(leadSortOptions, sort ?? '') ? (sort as LeadSort) : 'updated:desc',
  };
}

export function getDefaultLeadStatus(slug: string): LeadStatusFilter {
  if (slug === 'lost-leads') return 'lost';
  return 'all';
}

/**
 * Where a Sales Consultant lands on My Leads.
 *
 * New is today's handoffs, Pending is the uncontacted backlog from before
 * today, so the useful order is: triage what arrived today, and if nothing did,
 * work the backlog. The tab a consultant lands on has to agree with the count
 * printed on it -- landing on Pending while the New tab reads `1` makes that
 * lead look lost, which is what `> 1` used to do.
 *
 * Falling through twice is deliberate: with both queues empty, All at least
 * shows the book of business rather than an empty table.
 */
export function getSalesMyLeadsDefaultStatus(
  newLeadCount: number,
  pendingLeadCount: number,
): LeadStatusFilter {
  if (newLeadCount > 0) return 'sales-new';
  if (pendingLeadCount > 0) return 'sales-pending';
  return 'all';
}

/**
 * Which way the overdue block runs, or null when the list is on a sort that
 * does not lead with overdue follow-ups (name, created, oldest activity).
 *
 * `asc` is the default and needs nothing in the URL: most overdue first.
 * `desc` puts the follow-up that was missed most recently first.
 */
export function leadOverdueDirection(sort: LeadSort): 'asc' | 'desc' | null {
  if (sort === 'updated:desc' || sort === 'overdue:asc' || sort === 'followup:asc') return 'asc';
  if (sort === 'overdue:desc' || sort === 'followup:desc') return 'desc';
  return null;
}

/**
 * The sort a lead list is actually requested with.
 *
 * A lead whose follow-up is already due is the one that needs a call now, so
 * on every tab it sits above the rest; ordering by last update alone buried it
 * under whichever lead was touched last. Below the overdue block:
 *
 * - Follow-up tab: the remaining follow-ups by due time, in the same direction.
 *   It is a due-date queue, not a recency list.
 * - Every other tab: the usual latest-activity order.
 *
 * Every filter applies first, so this only decides the order of what is left.
 * A sort that is not about follow-ups (name, created) is passed through.
 */
export function resolveLeadSort(query: Pick<LeadQuery, 'status' | 'sort'>): LeadSort {
  if (query.sort === 'activity:desc') return 'updated:desc';
  const direction = leadOverdueDirection(query.sort);
  if (!direction) return query.sort;
  return query.status === 'follow-up' ? `followup:${direction}` : `overdue:${direction}`;
}

export function toLeadQueryString(query: LeadQuery) {
  const params = new URLSearchParams();
  if (query.page > 1) params.set('page', String(query.page));
  if (query.pageSize !== 25) params.set('pageSize', String(query.pageSize));
  if (query.search) params.set('q', query.search);
  if (query.status !== 'all') params.set('status', query.status);
  if (query.model) params.set('model', query.model);
  if (query.source) params.set('source', query.source);
  if (query.stage !== 'all') params.set('stage', query.stage);
  if (query.temperature !== 'all') params.set('temperature', query.temperature);
  if (query.buyerType !== 'all') params.set('buyer', query.buyerType);
  if (query.followupFrom) params.set('followupFrom', query.followupFrom);
  if (query.followupTo) params.set('followupTo', query.followupTo);
  if (query.createdFrom) params.set('createdFrom', query.createdFrom);
  if (query.createdTo) params.set('createdTo', query.createdTo);
  if (query.branch) params.set('branch', query.branch);
  if (query.team) params.set('team', query.team);
  if (query.owner) params.set('owner', query.owner);
  if (query.sort !== 'updated:desc') params.set('sort', query.sort);
  return params.toString();
}

export function isUuid(value: string) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

export class LeadVersionConflictError extends Error {
  constructor() {
    super('LEAD_VERSION_CONFLICT');
    this.name = 'LeadVersionConflictError';
  }
}

export function isLeadVersionConflict(error: unknown) {
  return (
    error instanceof LeadVersionConflictError ||
    (typeof error === 'object' &&
      error !== null &&
      (isVersionConflictCode((error as { code?: string }).code) ||
        (error as { message?: string }).message === 'LEAD_VERSION_CONFLICT'))
  );
}

export function toPostgrestSearchTerm(value: string) {
  // PostgREST's OR grammar treats punctuation as syntax. The supported lead search
  // keys (UUID, customer name and normalized phone) do not need those characters,
  // so remove them before a value reaches the filter expression.
  return value
    .normalize('NFKC')
    .replace(/[^\p{L}\p{N}\s+@-]/gu, '')
    .trim();
}
