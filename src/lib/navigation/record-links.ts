/**
 * Where a record opens when you press it.
 *
 * There are two detail pages and they answer different questions. Customer 360
 * is the person: who they are, every lead they have ever had, their vehicles,
 * documents and bookings. The lead page is one opportunity: its calls, its
 * messages, its follow-ups, its appointments.
 *
 * Almost every workspace row — an appointment, a follow-up, a task, a test
 * drive, a quotation, a call — belongs to a lead, not to a person in general.
 * Sending all of them to Customer 360 meant pressing a follow-up landed you on
 * a page that could not tell you which of the customer's leads it was for, and
 * you had to find your way back down into the right lead by hand.
 *
 * So: a row that knows its lead opens that lead. A row that only knows the
 * customer opens the customer. Customer 360 stays reachable from the lead page
 * and from explicit "Open customer 360" actions, which is the direction that
 * actually adds information rather than losing it.
 */
export function recordDetailHref(
  role: string,
  record: { lead_id?: string | null; customer_id?: string | null },
) {
  if (record.lead_id) return `/${role}/leads/${record.lead_id}`;
  if (record.customer_id) return `/${role}/customers/${record.customer_id}`;
  return null;
}

export function customerDetailHref(role: string, customerId: string) {
  return `/${role}/customers/${customerId}`;
}

export function leadDetailHref(role: string, leadId: string) {
  return `/${role}/leads/${leadId}`;
}

/**
 * My Leads with one lead marked. `focus` alone only marks a row that is already
 * on the loaded page, and a dashboard lead is often several pages in, so the
 * customer's mobile goes in as the list search: the lead (or the phone group it
 * sits in) is then the result, and the focus marks and scrolls to it.
 */
export function myLeadsFocusHref(role: string, lead: { id: string; phone: string | null }) {
  const params = new URLSearchParams({ status: 'all' });
  const mobile = (lead.phone ?? '').replace(/\D/g, '').slice(-10);
  if (mobile.length === 10) params.set('q', mobile);
  params.set('focus', lead.id);
  return `/${role}/my-leads?${params.toString()}`;
}

export function notificationDetailHref(
  role: string,
  resourceType: string | null,
  resourceId: string | null,
) {
  if (!resourceId || !resourceType) return null;
  if (resourceType === 'followup')
    return `/${role}/follow-ups?status=all&q=${encodeURIComponent(resourceId)}&focus=${encodeURIComponent(resourceId)}`;
  if (resourceType === 'lead') return leadDetailHref(role, resourceId);
  if (resourceType === 'customer') return customerDetailHref(role, resourceId);
  if (resourceType === 'stock_order') {
    // "Has it arrived?" reminders land on the On order list, where Mark arrived lives.
    if (role === 'inventory' || role === 'inventory-executive')
      return `/${role}/vehicle-inventory?view=orders`;
    return null;
  }
  // The owner's question, or the answer to it, opens over whatever dashboard the person has.
  if (resourceType === 'owner_question')
    return `/${role}/dashboard?question=${encodeURIComponent(resourceId)}`;
  if (resourceType.startsWith('owner_alert_')) {
    if (role !== 'business-owner') return null;
    if (resourceType === 'owner_alert_review') return '/business-owner/customer-happiness';
    if (resourceType === 'owner_alert_stock') return '/business-owner/stock';
    if (resourceType === 'owner_alert_credits') return '/business-owner/credits-usage';
    return '/business-owner/showroom-performance';
  }
  if (resourceType === 'platform_incident') return '/super-admin/my-alerts';
  // A ticket opens in the Super Admin's list; our answer opens in Help & support.
  if (resourceType === 'support_ticket')
    return role === 'super-admin'
      ? `/super-admin/support-tickets?ticket=${encodeURIComponent(resourceId)}`
      : `/${role}/dashboard?help=${encodeURIComponent(resourceId)}`;
  if (resourceType === 'platform_bill')
    return role === 'business-owner' ? '/business-owner/credits-usage' : null;
  // Connection, Credits, backup and other system alerts are listed with their fix link.
  if (resourceType === 'admin_incident') return `/${role}/alerts-notifications`;
  if (resourceType === 'finance_case') {
    // Finance desk notifications open the case on the right of the Finance Cases list.
    if (role === 'finance' || role === 'finance-executive')
      return `/${role}/finance-cases?view=ALL&case=${encodeURIComponent(resourceId)}`;
    return null;
  }
  if (resourceType === 'insurance_case') {
    // Insurance desk notifications open the case on the right of the Insurance Cases list.
    if (role === 'insurance' || role === 'insurance-executive')
      return `/${role}/insurance-cases?view=ALL&case=${encodeURIComponent(resourceId)}`;
    return null;
  }
  if (resourceType === 'rto_case') {
    // RTO desk notifications open the case on the right of the RTO Cases list.
    if (role === 'rto' || role === 'rto-executive')
      return `/${role}/rto-cases?view=ALL&case=${encodeURIComponent(resourceId)}`;
    return null;
  }
  if (resourceType === 'delivery_case') {
    // Delivery desk notifications open the case on the right of the Deliveries list.
    if (role === 'delivery' || role === 'delivery-executive')
      return `/${role}/upcoming-deliveries?view=ALL&case=${encodeURIComponent(resourceId)}`;
    return null;
  }
  if (resourceType === 'exchange_case') {
    // Exchange desk notifications open the case on the right of Exchange Requests; Sales lands on
    // its own Exchange page with the request open.
    if (role === 'exchange' || role === 'exchange-executive')
      return `/${role}/exchange-requests?view=ALL&case=${encodeURIComponent(resourceId)}`;
    if (role === 'sales-consultant')
      return `/${role}/exchange?view=ALL&case=${encodeURIComponent(resourceId)}`;
    return null;
  }
  if (resourceType === 'customer_care_case') {
    // The Customer Relationship desk opens the case on Customer Cases; a department manager the
    // case was sent to gets the Complaint reply sheet over their own dashboard.
    if (role === 'customer-care' || role === 'customer-relationship-executive')
      return `/${role}/customer-cases?view=ALL&case=${encodeURIComponent(resourceId)}`;
    return `/${role}/dashboard?complaint=${encodeURIComponent(resourceId)}`;
  }
  if (resourceType === 'care_call') {
    if (role === 'customer-care' || role === 'customer-relationship-executive')
      return `/${role}/follow-ups?view=ALL&call=${encodeURIComponent(resourceId)}`;
    return null;
  }
  if (
    resourceType === 'accessory_job' ||
    resourceType === 'accessory_order' ||
    resourceType === 'accessory_sale' ||
    resourceType === 'accessory_branch'
  ) {
    // Accessories desk notifications open the job, order or sale on the right of its list.
    if (role !== 'accessories-manager' && role !== 'accessories-executive') return null;
    const id = encodeURIComponent(resourceId);
    if (resourceType === 'accessory_job') return `/${role}/fitting-jobs?view=ALL&job=${id}`;
    if (resourceType === 'accessory_order') return `/${role}/stock?tab=orders&order=${id}`;
    if (resourceType === 'accessory_branch') return `/${role}/stock?tab=low&branch=${id}`;
    return `/${role}/counter-sales?view=ALL&sale=${id}`;
  }
  if (
    resourceType === 'social_post_group' ||
    resourceType === 'marketing_approval' ||
    resourceType === 'marketing_source_alert' ||
    resourceType === 'social_comment'
  ) {
    // Digital Marketing desk notifications: the post on the calendar, the approval, the quiet source.
    if (role !== 'digital-marketing' && role !== 'digital-marketing-executive') return null;
    const id = encodeURIComponent(resourceId);
    if (resourceType === 'social_post_group') return `/${role}/content-planner?group=${id}`;
    if (resourceType === 'marketing_approval') return `/${role}/approvals`;
    if (resourceType === 'social_comment') return `/${role}/comments?comment=${id}`;
    return `/${role}/lead-analytics?tab=ALERTS`;
  }
  if (resourceType === 'approval') {
    // Approvers land on their list. The person who asked reads the answer in the notification.
    return [
      'team-manager',
      'showroom-manager',
      'gm-sales',
      'client-admin',
      'system-administrator',
      'business-owner',
    ].includes(role)
      ? `/${role}/approvals`
      : null;
  }
  if (resourceType === 'master_data_request') {
    // Approvers land on their Requests tab; the person who asked lands on the page they work in.
    if (role === 'client-admin' || role === 'system-administrator')
      return `/${role}/crm-configuration?view=requests`;
    if (role === 'inventory' || role === 'inventory-executive') return `/${role}/vehicle-inventory`;
    return null;
  }
  return null;
}

const PUSH_OPEN_PATTERN =
  /^(lead|customer|followup|stock_order|finance_case|insurance_case|rto_case|delivery_case|exchange_case|customer_care_case|care_call|accessory_job|accessory_order|accessory_sale|social_post_group|marketing_approval|marketing_source_alert|social_comment|approval):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

/** A browser push opens `/?open=lead:<uuid>` (crm-worker tasks/push.rs); this is where it lands. */
export function pushOpenHref(role: string, open: string | null) {
  const match = open ? PUSH_OPEN_PATTERN.exec(open) : null;
  if (!match) return null;
  return notificationDetailHref(role, match[1].toLowerCase(), match[2].toLowerCase());
}
