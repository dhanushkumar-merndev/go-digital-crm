/** What a refusal by the plan or a switched-off module means, for whoever pressed the button. */
const planErrors: Record<string, string> = {
  PLAN_CONNECTION_LIMIT:
    'Your plan has no room for another connection. Remove one you do not use, or ask Go Digital for a bigger plan.',
  PLAN_STORAGE_FULL:
    'Your storage is full. Ask Go Digital for a bigger plan; everything already saved stays.',
  PLAN_REPORT_LIMIT: "Your plan's reports for this month are used up.",
  ROLE_SEAT_LIMIT_REACHED:
    'Your plan has no free seat for this role. Disable a user who left, or ask Go Digital for more.',
  USER_LIMIT_REACHED:
    'Your plan has no room for another user. Disable a user who left, or ask Go Digital for more.',
  BRANCH_LIMIT_REACHED:
    'Your plan has no room for another branch. Ask Go Digital for a bigger plan.',
  MODULE_NOT_ENABLED: 'This part of the CRM is switched off for your dealership.',
  SUPPORT_SESSION_OVER: 'The support session is over. Nothing was changed.',
};

export function planErrorText(error: unknown): string | null {
  const message =
    error && typeof error === 'object' && 'message' in error ? String(error.message) : '';
  const code = Object.keys(planErrors).find((key) => message.includes(key));
  return code ? planErrors[code] : null;
}
