export const dealershipPageSizes = [25, 50, 100] as const;
export type DealershipPageSize = (typeof dealershipPageSizes)[number];

export const dealershipStatuses = [
  'all',
  'active',
  'onboarding',
  'under-review',
  'changes-required',
  'support-maintenance',
  'suspended',
  'rejected',
  'soft-deleted',
] as const;
export type DealershipStatus = (typeof dealershipStatuses)[number];

export const dealershipStatusValues = {
  active: 'ACTIVE',
  onboarding: 'ONBOARDING',
  'under-review': 'UNDER_REVIEW',
  'changes-required': 'CHANGES_REQUIRED',
  'support-maintenance': 'SUPPORT_MAINTENANCE',
  suspended: 'SUSPENDED',
  rejected: 'REJECTED',
  'soft-deleted': 'SOFT_DELETED',
} as const;

/** URL sort key → the `target_sort` value `get_platform_dealership_page` accepts. */
export const dealershipSortOptions = {
  'created:desc': 'created_desc',
  'created:asc': 'created_asc',
  'name:asc': 'name_asc',
  'name:desc': 'name_desc',
  'activity:desc': 'activity_desc',
  'health:asc': 'health',
  'credits:desc': 'credits_desc',
  'credits:asc': 'credits_asc',
  'users:desc': 'users_desc',
} as const;
export type DealershipSort = keyof typeof dealershipSortOptions;

/** Quick-view tabs on Dealerships; the server filters (target_view). */
export const dealershipViews = [
  'all',
  'attention',
  'healthy',
  'quiet',
  'low-credits',
  'onboarding',
  'suspended',
] as const;
export type DealershipView = (typeof dealershipViews)[number];
export const dealershipViewValues: Record<DealershipView, string> = {
  all: 'ALL',
  attention: 'ATTENTION',
  healthy: 'HEALTHY',
  quiet: 'QUIET',
  'low-credits': 'LOW_CREDITS',
  onboarding: 'ONBOARDING',
  suspended: 'SUSPENDED',
};

export type DealershipQuery = {
  view: DealershipView;
  page: number;
  pageSize: DealershipPageSize;
  search: string;
  status: DealershipStatus;
  sort: DealershipSort;
  /** Subscription plan id, or empty for every plan. */
  plan: string;
  /** State / region, matched case-insensitively. */
  state: string;
  /** Inclusive creation window (yyyy-mm-dd in IST). */
  createdFrom: string;
  createdTo: string;
};

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isoDayPattern = /^\d{4}-\d{2}-\d{2}$/;

function parseIsoDay(value: string | null) {
  return value && isoDayPattern.test(value) ? value : '';
}

export function parseDealershipQuery(params: URLSearchParams): DealershipQuery {
  const page = Number.parseInt(params.get('page') ?? '', 10);
  const pageSize = Number.parseInt(params.get('pageSize') ?? '', 10);
  const status = params.get('status');
  const sort = params.get('sort');
  const view = params.get('view');
  return {
    view: dealershipViews.includes(view as DealershipView) ? (view as DealershipView) : 'all',
    page: Number.isSafeInteger(page) && page > 0 ? page : 1,
    pageSize: dealershipPageSizes.includes(pageSize as DealershipPageSize)
      ? (pageSize as DealershipPageSize)
      : 25,
    search: (params.get('q') ?? '').trim().slice(0, 160),
    status: dealershipStatuses.includes(status as DealershipStatus)
      ? (status as DealershipStatus)
      : 'all',
    sort: Object.hasOwn(dealershipSortOptions, sort ?? '')
      ? (sort as DealershipSort)
      : 'created:desc',
    plan: uuidPattern.test(params.get('plan') ?? '') ? (params.get('plan') as string) : '',
    state: (params.get('state') ?? '').trim().slice(0, 80),
    createdFrom: parseIsoDay(params.get('createdFrom')),
    createdTo: parseIsoDay(params.get('createdTo')),
  };
}

export function toDealershipQueryString(query: DealershipQuery) {
  const params = new URLSearchParams();
  if (query.view !== 'all') params.set('view', query.view);
  if (query.page > 1) params.set('page', String(query.page));
  if (query.pageSize !== 25) params.set('pageSize', String(query.pageSize));
  if (query.search) params.set('q', query.search);
  if (query.status !== 'all') params.set('status', query.status);
  if (query.sort !== 'created:desc') params.set('sort', query.sort);
  if (query.plan) params.set('plan', query.plan);
  if (query.state) params.set('state', query.state);
  if (query.createdFrom) params.set('createdFrom', query.createdFrom);
  if (query.createdTo) params.set('createdTo', query.createdTo);
  return params.toString();
}

export function toDealershipSearchTerm(value: string) {
  return value
    .normalize('NFKC')
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .trim();
}

export function toOrganizationSlug(value: string) {
  return value
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63);
}
