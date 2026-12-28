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
/** The Business Owner's reports: the general ones, then one or two that matter from each desk. */
export const ownerReportKinds = [
  'SALES',
  'LEADS',
  'CALLS',
  'APPOINTMENTS',
  'DELIVERY_DELAYED',
  'INVENTORY_AGEING',
  'FINANCE_DISBURSEMENTS',
  'INSURANCE_RENEWALS',
  'RTO_PENDING',
  'ACCESSORY_SALES',
  'CARE_COMPLAINTS',
  'CARE_CSI',
  'MKT_AD_SPEND',
  'MKT_SOURCE_QUALITY',
  'AI_USAGE',
] as const;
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
/** Stock-desk reports (§54.7) for the Inventory Manager and Inventory Executive. */
export const inventoryReportKinds = [
  'INVENTORY_STOCK_REGISTER',
  'INVENTORY_AGEING',
  'INVENTORY_REQUESTS',
  'INVENTORY_REPLACEMENTS',
  'INVENTORY_TRANSFERS',
  'INVENTORY_FLEET',
  'INVENTORY_ACCESSORIES',
  'INVENTORY_TEAM',
] as const;
/** Finance desk reports; Payout is for the Finance Manager only (refused for executives). */
export const financeReportKinds = [
  'FINANCE_CASE_REGISTER',
  'FINANCE_LENDERS',
  'FINANCE_DISBURSEMENTS',
  'FINANCE_PENDING_DOCUMENTS',
  'FINANCE_TEAM',
  'FINANCE_PAYOUT',
] as const;
export const financeExecutiveReportKinds = financeReportKinds.filter(
  (kind) => kind !== 'FINANCE_PAYOUT',
);
/** Insurance desk reports; Payout is for the Insurance Manager only (refused for executives). */
export const insuranceReportKinds = [
  'INSURANCE_REGISTER',
  'INSURANCE_INSURERS',
  'INSURANCE_POLICIES',
  'INSURANCE_PENDING_DELIVERY',
  'INSURANCE_RENEWALS',
  'INSURANCE_TEAM',
  'INSURANCE_PAYOUT',
] as const;
export const insuranceExecutiveReportKinds = insuranceReportKinds.filter(
  (kind) => kind !== 'INSURANCE_PAYOUT',
);
/** RTO desk reports; Collected vs paid is for the RTO Manager only (refused for executives). */
export const rtoReportKinds = [
  'RTO_REGISTER',
  'RTO_PENDING',
  'RTO_FEES',
  'RTO_PLATES_RC',
  'RTO_TEMPORARY',
  'RTO_TEAM',
  'RTO_COLLECTED_VS_PAID',
] as const;
export const rtoExecutiveReportKinds = rtoReportKinds.filter(
  (kind) => kind !== 'RTO_COLLECTED_VS_PAID',
);
/** Delivery desk reports; Payment overrides is for the Delivery Manager only (refused for executives). */
export const deliveryReportKinds = [
  'DELIVERY_REGISTER',
  'DELIVERY_PENDING',
  'DELIVERY_DELAYED',
  'DELIVERY_BAYS',
  'DELIVERY_FEEDBACK',
  'DELIVERY_OVERRIDES',
] as const;
export const deliveryExecutiveReportKinds = deliveryReportKinds.filter(
  (kind) => kind !== 'DELIVERY_OVERRIDES',
);
/** Exchange desk reports; Approvals is for the Exchange Manager only (refused for executives). */
export const exchangeReportKinds = [
  'EXCHANGE_REGISTER',
  'EXCHANGE_PENDING',
  'EXCHANGE_OFFERS',
  'EXCHANGE_TRANSFERS',
  'EXCHANGE_PAYOFFS',
  'EXCHANGE_APPROVALS',
] as const;
export const exchangeExecutiveReportKinds = exchangeReportKinds.filter(
  (kind) => kind !== 'EXCHANGE_APPROVALS',
);
/** Customer Relationship desk reports; Team is for the Customer Relationship Manager only. */
export const customerRelationshipReportKinds = [
  'CARE_CSI',
  'CARE_CALLS',
  'CARE_COMPLAINTS',
  'CARE_FEEDBACK',
  'CARE_LIFE_CALLS',
  'CARE_TEAM',
] as const;
export const customerRelationshipExecutiveReportKinds = customerRelationshipReportKinds.filter(
  (kind) => kind !== 'CARE_TEAM',
);
export const accessoriesReportKinds = [
  'ACCESSORY_SALES',
  'ACCESSORY_PER_CAR',
  'ACCESSORY_FITTING',
  'ACCESSORY_STOCK',
  'ACCESSORY_ORDERS',
  'ACCESSORY_RETURNS',
  'ACCESSORY_TEAM',
] as const;
export const accessoriesExecutiveReportKinds = accessoriesReportKinds.filter(
  (kind) => kind !== 'ACCESSORY_TEAM',
);
// The Digital Marketing desk (owner plan 2026-12-17); Approvals is the Manager's.
export const marketingDeskReportKinds = [
  'MKT_LEADS_BY_DAY',
  'MKT_SOURCE_QUALITY',
  'MKT_AD_SPEND',
  'MKT_POSTS',
  'MKT_BULK',
  'MKT_APPROVALS',
  'LEADS',
  'MARKETING',
] as const;
export const marketingDeskExecutiveReportKinds = marketingDeskReportKinds.filter(
  (kind) => kind !== 'MKT_APPROVALS',
);
export type ReportKind =
  | (typeof reportKinds)[number]
  | (typeof adminReportKinds)[number]
  | (typeof inventoryReportKinds)[number]
  | (typeof financeReportKinds)[number]
  | (typeof insuranceReportKinds)[number]
  | (typeof rtoReportKinds)[number]
  | (typeof deliveryReportKinds)[number]
  | (typeof exchangeReportKinds)[number]
  | (typeof customerRelationshipReportKinds)[number]
  | (typeof accessoriesReportKinds)[number]
  | (typeof marketingDeskReportKinds)[number];

const reportNames: Partial<Record<string, string>> = {
  LOGIN_SECURITY: 'Login & security',
  AI_USAGE: 'AI usage',
  AUDIT_EXPORT: 'Audit log export',
  INVENTORY_STOCK_REGISTER: 'Stock register',
  INVENTORY_AGEING: 'Stock ageing',
  INVENTORY_REQUESTS: 'Request turnaround',
  INVENTORY_REPLACEMENTS: 'Replacements and releases',
  INVENTORY_TRANSFERS: 'Branch transfers',
  INVENTORY_FLEET: 'Test-drive fleet',
  INVENTORY_ACCESSORIES: 'Accessory stock',
  INVENTORY_TEAM: 'Team work',
  FINANCE_CASE_REGISTER: 'Finance case register',
  FINANCE_LENDERS: 'Lender performance',
  FINANCE_DISBURSEMENTS: 'Disbursements',
  FINANCE_PENDING_DOCUMENTS: 'Pending documents',
  FINANCE_TEAM: 'Finance team work',
  FINANCE_PAYOUT: 'Lender payout',
  INSURANCE_REGISTER: 'Insurance case register',
  INSURANCE_INSURERS: 'Insurer performance',
  INSURANCE_POLICIES: 'Policies issued',
  INSURANCE_PENDING_DELIVERY: 'Not insured before delivery',
  INSURANCE_RENEWALS: 'Renewals',
  INSURANCE_TEAM: 'Insurance team work',
  INSURANCE_PAYOUT: 'Insurer payout',
  RTO_REGISTER: 'RTO case register',
  RTO_PENDING: 'Pending registrations',
  RTO_FEES: 'Tax and fees paid',
  RTO_PLATES_RC: 'Plates and RC pending',
  RTO_TEMPORARY: 'Temporary registrations',
  RTO_TEAM: 'RTO team work',
  RTO_COLLECTED_VS_PAID: 'Collected vs paid',
  DELIVERY_REGISTER: 'Delivery register',
  DELIVERY_PENDING: 'Pending deliveries',
  DELIVERY_DELAYED: 'Delayed deliveries',
  DELIVERY_BAYS: 'Bay use',
  DELIVERY_FEEDBACK: 'Delivery feedback',
  DELIVERY_OVERRIDES: 'Payment overrides',
  EXCHANGE_REGISTER: 'Exchange register',
  EXCHANGE_PENDING: 'Open exchanges',
  EXCHANGE_OFFERS: 'Offers and conversion',
  EXCHANGE_TRANSFERS: 'Papers and RC transfers',
  EXCHANGE_PAYOFFS: 'Loan payoffs',
  EXCHANGE_APPROVALS: 'Price approvals',
  CARE_CSI: 'Customer satisfaction (CSI)',
  CARE_CALLS: 'Follow-up calls',
  CARE_COMPLAINTS: 'Complaints & queries',
  CARE_FEEDBACK: 'Feedback & reviews',
  CARE_LIFE_CALLS: 'Birthday, service & renewal calls',
  CARE_TEAM: 'Team',
  ACCESSORY_SALES: 'Accessory sales',
  ACCESSORY_PER_CAR: 'Accessories per car',
  ACCESSORY_FITTING: 'Fitting register',
  ACCESSORY_STOCK: 'Stock and value',
  ACCESSORY_ORDERS: 'Supplier orders',
  ACCESSORY_RETURNS: 'Returns',
  ACCESSORY_TEAM: 'Team',
  MKT_LEADS_BY_DAY: 'Leads by source, by day',
  MKT_SOURCE_QUALITY: 'Source quality',
  MKT_AD_SPEND: 'Ad spend (Meta and Google)',
  MKT_POSTS: 'Posts and engagement',
  MKT_BULK: 'Bulk sends',
  MKT_APPROVALS: 'Approvals',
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
  LEADS: 'How many leads came from each source and where they stand',
  CALLS: 'How many calls, how they ended and how long they took',
  APPOINTMENTS: 'How many visits and test drives are booked, done or missed',
  SALES: 'Quotations and bookings: how many and what they are worth',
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
  INVENTORY_STOCK_REGISTER: 'Every sales car in stock with VIN, status, booking and age',
  INVENTORY_AGEING: 'Unsold cars by age band with their value',
  INVENTORY_REQUESTS: 'Requests of the last 90 days: who took and closed them, and how fast',
  INVENTORY_REPLACEMENTS: 'Cars replaced or released on bookings, with the reason',
  INVENTORY_TRANSFERS: 'Branch transfers with dispatch, arrival and days in transit',
  INVENTORY_FLEET: 'Demo cars with registration, insurance, PUC, condition and drives',
  INVENTORY_ACCESSORIES: 'Accessory stock per branch with reserved units and reorder level',
  INVENTORY_TEAM: 'Each inventory person’s requests over the last 30 days',
  FINANCE_CASE_REGISTER: 'Every finance case opened in the period: loan, lenders, documents, stage',
  FINANCE_LENDERS: 'Per lender: applications, approvals, rejections, rate and days to decide',
  FINANCE_DISBURSEMENTS: 'Loans paid out with DO, UTR and the payment posted to the booking',
  FINANCE_PENDING_DOCUMENTS: 'Open cases still missing documents, oldest first',
  FINANCE_TEAM: 'Each Finance person’s applications, approvals and disbursals',
  FINANCE_PAYOUT: 'Payout expected and received from lenders, per case',
  INSURANCE_REGISTER: 'Every insurance case opened in the period: insurer, premium, KYC, stage',
  INSURANCE_INSURERS: 'Per insurer: quotes, times chosen, policies, premium and days to issue',
  INSURANCE_POLICIES: 'Policies issued with IDV, premium split, add-ons and loan bank',
  INSURANCE_PENDING_DELIVERY: 'Cars delivering within 7 days (or late) that are not insured yet',
  INSURANCE_RENEWALS: 'Own-damage renewals due or decided in the period',
  INSURANCE_TEAM: 'Each Insurance person’s quotes, proposals, policies and renewals',
  INSURANCE_PAYOUT: 'Payout expected and received from insurers, per policy',
  RTO_REGISTER: 'Every RTO case opened in the period: office, type, application, number, stage',
  RTO_PENDING: 'Cars not yet registered, with days waiting and the delivery date',
  RTO_FEES: 'Road tax and fees paid, per line, with receipt numbers',
  RTO_PLATES_RC: 'Registered cars with the number plate or RC card still pending',
  RTO_TEMPORARY: 'Temporary registrations with their validity, expiring first',
  RTO_TEAM: 'Each RTO person’s cases taken, submitted, registered and completed',
  RTO_COLLECTED_VS_PAID: 'RTO amount on the quotation against tax and fees actually paid',
  DELIVERY_REGISTER: 'Every car delivered in the period: gate pass, odometer, keys, documents',
  DELIVERY_PENDING: 'Open deliveries with promised date, slot and what still blocks them',
  DELIVERY_DELAYED: 'Delivered after the promised date, or still open and past it',
  DELIVERY_BAYS: 'Each delivery bay: slots booked, used, moved and cancelled',
  DELIVERY_FEEDBACK: 'Delivered cars with the customer’s rating and comments',
  DELIVERY_OVERRIDES: 'Cars allowed out before payment was covered, with the reason',
  EXCHANGE_REGISTER:
    'Every old car asked about in the period: expected, offered and agreed price, credit, outcome',
  EXCHANGE_PENDING: 'Open exchanges with their stage, what is next and the papers still missing',
  EXCHANGE_OFFERS:
    'Offers made: expected vs offered vs agreed, the gap, and why customers declined',
  EXCHANGE_TRANSFERS:
    'Cars taken in: papers missing, RC transfer filed and done, days since pickup',
  EXCHANGE_PAYOFFS: 'Loans paid off for customers, the credit to the booking and any shortfall',
  EXCHANGE_APPROVALS: 'Prices sent above the limit for approval and what was decided',
  CARE_CSI:
    'Average score of the calls after delivery by showroom, Sales Consultant and car, with how many were not satisfied',
  CARE_CALLS: 'Day 1, 7 and 30 calls: outcome, tries, score and any complaint they opened',
  CARE_COMPLAINTS:
    'Complaints and queries opened: department, deadline, hours to resolve and whether the customer was satisfied',
  CARE_FEEDBACK: 'Feedback forms sent and filled, ratings, and Google reviews opened',
  CARE_LIFE_CALLS: 'Birthday, anniversary, first service and insurance renewal calls',
  CARE_TEAM: 'Each person: calls made and done, average score, open cases and resolved on time',
  ACCESSORY_SALES:
    'Every accessory sold, on a booking or at the counter: item, category, price, discount and who sold it',
  ACCESSORY_PER_CAR: 'Accessories value per delivered car, by Sales Consultant and by model',
  ACCESSORY_FITTING:
    'Fitting jobs: car, items, due date, days to fit, quality check fails and who fitted',
  ACCESSORY_STOCK:
    'Stock by branch: quantity, reserved, free, reorder level, value at cost and days since last movement',
  ACCESSORY_ORDERS: 'Supplier orders: supplier, items, value, expected date, received and late',
  ACCESSORY_RETURNS: 'Items removed or returned after fitting, with the reason and who approved',
  ACCESSORY_TEAM:
    'Each person: jobs fitted, on time, quality check fails, counter sales and add-ons',
  MKT_LEADS_BY_DAY: 'Every day, every source and showroom: leads, contacted, qualified and lost',
  MKT_SOURCE_QUALITY:
    'Per source: leads, contacted, qualified, test drives, quotations, bookings, lost, conversion and duplicates',
  MKT_AD_SPEND: 'Per campaign and day: spend, impressions, clicks, platform leads and conversions',
  MKT_POSTS:
    'Every post on every platform: status, who wrote and approved it, likes, comments, shares and views',
  MKT_BULK:
    'Every bulk send: channel, time, people, sent, failed, left out as Do not contact, who asked and approved',
  MKT_APPROVALS:
    'Everything asked for approval: who asked, who decided, how long it waited and why',
};
