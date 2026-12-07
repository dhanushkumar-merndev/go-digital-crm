export const reportPageSizes = [25, 50, 100] as const;
export type ReportPageSize = (typeof reportPageSizes)[number];

export type ReportExportQuery = { page: number; pageSize: ReportPageSize; search: string };

export function parseReportExportQuery(params: URLSearchParams): ReportExportQuery {
  const page = Number.parseInt(params.get('page') ?? '', 10);
  const pageSize = Number.parseInt(params.get('pageSize') ?? '', 10);
  return {
    page: Number.isSafeInteger(page) && page > 0 ? page : 1,
    pageSize: reportPageSizes.includes(pageSize as ReportPageSize)
      ? (pageSize as ReportPageSize)
      : 25,
    search: (params.get('q') ?? '').trim().slice(0, 80),
  };
}

export function toReportExportQueryString(query: ReportExportQuery) {
  const params = new URLSearchParams();
  if (query.page > 1) params.set('page', String(query.page));
  if (query.pageSize !== 25) params.set('pageSize', String(query.pageSize));
  if (query.search) params.set('q', query.search);
  return params.toString();
}

export const reportKinds = [
  'LEADS',
  'CALLS',
  'APPOINTMENTS',
  'SALES',
  'INVENTORY',
  'MARKETING',
] as const;

/**
 * Administration reports (§54.6 §58, §54.8 §47) for Client Admin and System Administrator:
 * users, access, integrations, AI and audit, rather than another copy of the sales reports.
 * Each one is checked on the server against its own permission.
 */
export const adminReportKinds = [
  'USER_ACTIVITY',
  'USER_DISTRIBUTION',
  'LOGIN_SECURITY',
  'BRANCH_USAGE',
  'ASSIGNMENT_HEALTH',
  'MODULE_USAGE',
  'INTEGRATION_HEALTH',
  'INTEGRATION_ERRORS',
  'AI_USAGE',
  'AUDIT_EXPORT',
] as const;
export type ReportKind = (typeof reportKinds)[number] | (typeof adminReportKinds)[number];

const reportNames: Partial<Record<string, string>> = {
  LOGIN_SECURITY: 'Login & security',
  AI_USAGE: 'AI usage',
  AUDIT_EXPORT: 'Audit log export',
};

export function reportLabel(value: string) {
  const named = reportNames[value];
  if (named) return named;
  return value
    .toLowerCase()
    .split('_')
    .map((part) => `${part[0]?.toUpperCase() ?? ''}${part.slice(1)}`)
    .join(' ');
}

/** One line under each report tile, so people pick the right file without opening it. */
export const reportDescriptions: Partial<Record<ReportKind, string>> = {
  LEADS: 'Every lead in your scope with source, stage and owner',
  CALLS: 'Calls with outcome, duration and who made them',
  APPOINTMENTS: 'Showroom visits and test drives with their status',
  SALES: 'Quotations and bookings with amounts',
  INVENTORY: 'Vehicles in stock, reserved and allocated',
  MARKETING: 'Lead sources and campaigns with conversions',
  USER_ACTIVITY: 'Who signed in and what each user did',
  USER_DISTRIBUTION: 'Users by role, branch and team',
  LOGIN_SECURITY: 'Failed sign-ins, locks and MFA status',
  BRANCH_USAGE: 'Users, leads and bookings per branch',
  ASSIGNMENT_HEALTH: 'Unassigned and slow-to-assign leads by team',
  MODULE_USAGE: 'Which modules each role can reach and use',
  INTEGRATION_HEALTH: 'Each connection with its last success and errors',
  INTEGRATION_ERRORS: 'Provider events that failed or could not be mapped',
  AI_USAGE: 'Credits spent per AI feature and per user',
  AUDIT_EXPORT: 'The audit trail, up to 10,000 recent events',
};
