/** "billing.payment_recorded" → "Billing: payment recorded". Audit actions, for reading. */
export function plainAction(action: string) {
  const [area, ...rest] = action.replace(/^platform\./, '').split('.');
  const words = (text: string) =>
    text
      .replace(/[_-]+/g, ' ')
      .replace(/\b(ai|gbp|mfa|rto|sla|ivr)\b/gi, (word) => word.toUpperCase());
  const first = words(area).replace(/^./, (letter) => letter.toUpperCase());
  return rest.length ? `${first}: ${words(rest.join(' '))}` : first;
}
