/**
 * Pure Super Admin contracts shared by the pages and tests/api: no client, no aliases, so
 * the API tests can import them directly.
 */

/** Every link an attention row can carry; anything else is refused rather than rendered. */
export const platformAttentionHref =
  /^\/super-admin\/(?:(?:dealerships|onboarding-reviews|support-sessions)(?:\?status=[a-z-]+)?|integrations-providers|(?:credits-usage|data-retention)\/[0-9a-f-]{36})$/;

export const platformReportKeys = [
  'tenant_usage',
  'dealership_growth',
  'credit_consumption',
  'module_adoption',
  'plan_usage',
  'integration_health',
  'error_rate',
  'support_usage',
  'security_events',
  'retention',
] as const;
export type PlatformReportKey = (typeof platformReportKeys)[number];

export const platformReportCatalog: Record<
  PlatformReportKey,
  { label: string; description: string; usesRange: boolean }
> = {
  tenant_usage: {
    label: 'Dealership usage',
    description: 'Branches, users, leads, bookings and Credits used per dealership.',
    usesRange: true,
  },
  dealership_growth: {
    label: 'Dealership growth',
    description: 'New, activated and suspended dealerships per day.',
    usesRange: true,
  },
  credit_consumption: {
    label: 'Credit consumption',
    description: 'Credits allocated, consumed and adjusted per dealership, with the balance now.',
    usesRange: true,
  },
  module_adoption: {
    label: 'Module adoption',
    description: 'How many dealerships have each module on. A snapshot of today.',
    usesRange: false,
  },
  plan_usage: {
    label: 'Plan usage',
    description: 'Dealerships and users on each plan, against the plan limits. Today.',
    usesRange: false,
  },
  integration_health: {
    label: 'Integration health',
    description: 'Connections, failing connections and provider events per provider.',
    usesRange: true,
  },
  error_rate: {
    label: 'Errors by service',
    description: 'Recorded errors per service and how many dealerships they touched.',
    usesRange: true,
  },
  support_usage: {
    label: 'Support usage',
    description: 'Support requests, decisions, sessions and minutes per dealership.',
    usesRange: true,
  },
  security_events: {
    label: 'Security events',
    description: 'Failed sign-ins, lockouts and MFA failures per day.',
    usesRange: true,
  },
  retention: {
    label: 'Retention and deletion',
    description: 'Dealership deletion requests, purge dates, holds and restores.',
    usesRange: true,
  },
};

/** The report as CSV: four metadata lines, a blank line, the column labels, every row. */
export function reportCsv(report: {
  report: string;
  from: string;
  to: string;
  generated_at: string;
  columns: Array<{ key: string; label: string }>;
  rows: Array<Record<string, string | number | boolean | null>>;
}) {
  const escape = (value: unknown) => {
    const text = value === null || value === undefined ? '' : String(value);
    return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
  };
  const lines = [
    `Report,${escape(report.report)}`,
    `From,${report.from}`,
    `To,${report.to}`,
    `Generated at,${report.generated_at}`,
    '',
    report.columns.map((column) => escape(column.label)).join(','),
    ...report.rows.map((row) => report.columns.map((column) => escape(row[column.key])).join(',')),
  ];
  return `${lines.join('\r\n')}\r\n`;
}
