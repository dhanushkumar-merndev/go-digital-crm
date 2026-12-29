import type { RoleKey } from './types';

/**
 * Which platform module a page belongs to. A Super Admin can turn a module off for one
 * dealership (Modules & Entitlements); its pages then leave that dealership's sidebar and
 * the route answers "not enabled". Data is never touched.
 *
 * Department roles belong wholly to one module, so every page of theirs maps to it. Sales
 * roles keep their workspace; only the module-specific pages map. Pages not listed (lead
 * work, dashboards, admin) are always on.
 */
const roleModules: Partial<Record<RoleKey, string>> = {
  inventory: 'inventory',
  'inventory-executive': 'inventory',
  finance: 'finance',
  'finance-executive': 'finance',
  insurance: 'insurance',
  'insurance-executive': 'insurance',
  rto: 'rto',
  'rto-executive': 'rto',
  exchange: 'exchange',
  'exchange-executive': 'exchange',
  delivery: 'delivery',
  'delivery-executive': 'delivery',
  'customer-care': 'customer-care',
  'customer-relationship-executive': 'customer-care',
  'digital-marketing': 'marketing',
  'digital-marketing-executive': 'marketing',
};

const slugModules: Record<string, string> = {
  calls: 'calls',
  'team-calls': 'calls',
  appointments: 'appointments',
  'test-drives': 'test-drives',
  quotations: 'quotations',
  bookings: 'bookings',
  'bookings-overview': 'bookings',
  'stock-check': 'inventory',
  exchange: 'exchange',
};

/** The owner reads several departments; only the pages about one of them follow its switch. */
const ownerModules: Record<string, string> = { stock: 'inventory', marketing: 'marketing' };

/** The core of the CRM. The server never switches these off. */
export function isCoreModule(moduleKey: string) {
  return moduleKey === 'customers' || moduleKey === 'leads';
}

export function moduleForPage(role: RoleKey, slug: string): string | null {
  // A department's dashboard and reports are part of that department.
  const roleModule = roleModules[role];
  if (roleModule) return roleModule;
  if (role === 'business-owner' && ownerModules[slug]) return ownerModules[slug];
  return slugModules[slug] ?? null;
}

/** The roles a dealership's module switch never applies to. */
export function roleIgnoresModules(role: RoleKey) {
  return role === 'super-admin';
}
