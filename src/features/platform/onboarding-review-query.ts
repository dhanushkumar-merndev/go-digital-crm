export const onboardingReviewPageSizes = [25, 50, 100] as const;
export type OnboardingReviewPageSize = (typeof onboardingReviewPageSizes)[number];

/** The status tabs, in display order. `submitted` (waiting for review) is the default. */
export const onboardingReviewStatuses = [
  'submitted',
  'changes-required',
  'approved',
  'rejected',
  'all',
] as const;
export type OnboardingReviewStatus = (typeof onboardingReviewStatuses)[number];

export const onboardingReviewStatusLabels: Record<OnboardingReviewStatus, string> = {
  submitted: 'Pending review',
  'changes-required': 'Changes requested',
  approved: 'Approved',
  rejected: 'Rejected',
  all: 'All',
};

export const onboardingReviewStatusValues = {
  submitted: 'SUBMITTED',
  'changes-required': 'CHANGES_REQUIRED',
  approved: 'APPROVED',
  rejected: 'REJECTED',
} as const;

/** URL sort key → the RPC's sort value. */
export const onboardingReviewSortValues = {
  'submitted:desc': 'submitted_desc',
  'submitted:asc': 'submitted_asc',
  'dealership:asc': 'dealership_asc',
  'dealership:desc': 'dealership_desc',
} as const;
export type OnboardingReviewSort = keyof typeof onboardingReviewSortValues;

export const onboardingReviewSortLabels: Record<OnboardingReviewSort, string> = {
  'submitted:desc': 'Newest first',
  'submitted:asc': 'Oldest first',
  'dealership:asc': 'Dealership A–Z',
  'dealership:desc': 'Dealership Z–A',
};

export type OnboardingReviewQuery = {
  page: number;
  pageSize: OnboardingReviewPageSize;
  search: string;
  status: OnboardingReviewStatus;
  sort: OnboardingReviewSort;
};

export const defaultOnboardingReviewQuery: OnboardingReviewQuery = {
  page: 1,
  pageSize: 25,
  search: '',
  status: 'submitted',
  // Pending reviews are worked oldest first; the other tabs default to newest.
  sort: 'submitted:asc',
};

export function parseOnboardingReviewQuery(params: URLSearchParams): OnboardingReviewQuery {
  const page = Number.parseInt(params.get('page') ?? '', 10);
  const pageSize = Number.parseInt(params.get('pageSize') ?? '', 10);
  const status = params.get('status');
  const sort = params.get('sort');
  return {
    page: Number.isSafeInteger(page) && page > 0 ? page : 1,
    pageSize: onboardingReviewPageSizes.includes(pageSize as OnboardingReviewPageSize)
      ? (pageSize as OnboardingReviewPageSize)
      : 25,
    search: (params.get('q') ?? '').trim().slice(0, 160),
    status: onboardingReviewStatuses.includes(status as OnboardingReviewStatus)
      ? (status as OnboardingReviewStatus)
      : 'submitted',
    sort: Object.hasOwn(onboardingReviewSortValues, sort ?? '')
      ? (sort as OnboardingReviewSort)
      : 'submitted:asc',
  };
}

export function toOnboardingReviewQueryString(query: OnboardingReviewQuery) {
  const params = new URLSearchParams();
  if (query.page > 1) params.set('page', String(query.page));
  if (query.pageSize !== 25) params.set('pageSize', String(query.pageSize));
  if (query.search) params.set('q', query.search);
  if (query.status !== 'submitted') params.set('status', query.status);
  if (query.sort !== 'submitted:asc') params.set('sort', query.sort);
  return params.toString();
}
