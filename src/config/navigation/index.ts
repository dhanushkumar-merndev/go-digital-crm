import { NAVIGATION_CAPABILITIES } from './access';
import { voiceCallingEnabled } from '../../features/calling/voice-flag';
import type { NavItem, NavigationCapability, RoleKey, RoleNavigation } from './types';

type ItemDefinition = [string, string, string, NavigationCapability?];

// Pages served by the built-in voice server: listed only where it runs.
const calling = (definition: ItemDefinition): ItemDefinition[] =>
  voiceCallingEnabled ? [definition] : [];

// A page about settings every branch shares.
const allBranches = (title: string, slug: string, icon: string): ItemDefinition => [
  title,
  slug,
  icon,
  NAVIGATION_CAPABILITIES.ALL_BRANCHES,
];

const items = (definitions: Array<ItemDefinition | NavItem[]>) =>
  definitions.flatMap((definition): NavItem[] => {
    if (!isItemDefinition(definition)) return definition;
    const [title, slug, icon, requiredCapability] = definition;
    return [{ title, slug, icon, optional: Boolean(requiredCapability), requiredCapability }];
  });

function isItemDefinition(value: ItemDefinition | NavItem[]): value is ItemDefinition {
  return typeof value[0] === 'string';
}

// Consecutive items folded under one collapsible sidebar parent.
const group = (title: string, icon: string, definitions: ItemDefinition[]): NavItem[][] => [
  items(definitions).map((item) => ({ ...item, group: { title, icon } })),
];

// The Digital Marketing desk (owner plan 2026-12-17): the same pages for the Manager and the
// Executive; the Manager approves what the Executive writes.
const marketingDeskItems: Array<ItemDefinition | NavItem[]> = [
  ...group('Analytics', 'ChartNoAxesCombined', [
    ['Dashboard', 'dashboard', 'LayoutDashboard'],
    ['Leads', 'lead-analytics', 'ChartNoAxesCombined'],
    ['Ads', 'ads', 'Megaphone'],
  ]),
  ...group('Content', 'CalendarDays', [
    ['Content Planner', 'content-planner', 'CalendarDays'],
    ['Approvals', 'approvals', 'BadgeCheck'],
    ['Comments & Reviews', 'comments', 'MessageSquareMore'],
    ['AI Studio', 'ai-studio', 'Sparkles'],
    ['Asset Library', 'asset-library', 'Images'],
  ]),
  ...group('Campaigns', 'Send', [
    ['Bulk Campaigns', 'bulk-campaigns', 'Send'],
    ['Drip Campaigns', 'drip-campaigns', 'Repeat2'],
    ['Automations', 'automations', 'Workflow'],
    ['Review Results', 'reviews', 'Star'],
  ]),
  ['Reports', 'reports', 'FileChartColumn'],
  ['My Performance', 'my-performance', 'Trophy'],
];
// Settings (alerts, dates, AI guidance) is the Manager's only (owner review 2026-12-17).
const marketingManagerItems: Array<ItemDefinition | NavItem[]> = [
  ...marketingDeskItems,
  ['Settings', 'settings', 'Settings2'],
];

export const roleNavigation: Record<RoleKey, RoleNavigation> = {
  telecaller: {
    label: 'Telecaller / BDC Executive',
    shortLabel: 'Telecaller',
    scope: 'Own records',
    group: 'Sales',
    items: items([
      ['Dashboard', 'dashboard', 'LayoutDashboard'],
      ['My Leads', 'my-leads', 'Users'],
      ['Follow-ups', 'follow-ups', 'CalendarClock'],
      ['Tasks', 'tasks', 'ListTodo'],
      ['Activity Timeline', 'activity-timeline', 'History'],
      ['Calls', 'calls', 'Phone'],
      ['Inbox', 'messages', 'MessageCircleMore'],
      ['Reviews', 'reviews', 'Star'],
      ['Performance', 'performance', 'ChartNoAxesCombined'],
    ]),
  },
  'sales-consultant': {
    label: 'Sales Consultant',
    shortLabel: 'Sales Consultant',
    scope: 'Own records',
    group: 'Sales',
    items: items([
      ['Dashboard', 'dashboard', 'LayoutDashboard'],
      ['My Leads', 'my-leads', 'Users'],
      ['Follow-ups', 'follow-ups', 'CalendarClock'],
      ['Tasks', 'tasks', 'ListTodo'],
      ['Activity Timeline', 'activity-timeline', 'History'],
      ['Calls', 'calls', 'Phone'],
      ['Inbox', 'messages', 'MessageCircleMore'],
      ['Appointments', 'appointments', 'CalendarDays'],
      ['Test Drives', 'test-drives', 'Route'],
      ['Competitor Compare', 'competitor-compare', 'GitCompareArrows'],
      ['Quotations', 'quotations', 'FileText'],
      ['Stock Check', 'stock-check', 'CarFront'],
      ['Exchange', 'exchange', 'Repeat2'],
      ['Bookings', 'bookings', 'BadgeIndianRupee'],
      ['Reviews', 'reviews', 'Star'],
      ['Performance', 'performance', 'ChartNoAxesCombined'],
    ]),
  },
  'team-manager': {
    label: 'Team Manager',
    shortLabel: 'Team Manager',
    scope: 'Own team',
    group: 'Sales',
    items: items([
      ['Dashboard', 'dashboard', 'LayoutDashboard'],
      ...group('Leads', 'Users', [
        ['Team Leads', 'team-leads', 'Users'],
        ['Duplicate Approvals', 'duplicate-leads', 'BadgeCheck'],
        ['Lead Assignment', 'lead-assignment', 'UserRoundCheck'],
        ['Lost Leads', 'lost-leads', 'CircleOff'],
      ]),
      ...group('Activity', 'CalendarClock', [
        ['Follow-ups', 'follow-ups', 'CalendarClock'],
        ['Team Calls', 'team-calls', 'PhoneCall'],
        ...calling(['Live Calls', 'live-calls', 'Radio']),
        ['Team Activity', 'team-activity', 'History'],
        ['Appointments', 'appointments', 'CalendarDays'],
        ['Test Drives', 'test-drives', 'Route'],
      ]),
      ...group('Sales', 'BadgeIndianRupee', [
        ['Quotations', 'quotations', 'FileText'],
        ['Bookings', 'bookings', 'BadgeIndianRupee'],
        ['Approvals', 'approvals', 'BadgeCheck'],
      ]),
      ['Team Performance', 'team-performance', 'ChartNoAxesCombined'],
      ['Escalations', 'escalations', 'TriangleAlert'],
      ['Reports', 'reports', 'FileChartColumn'],
    ]),
  },
  'showroom-manager': {
    label: 'Sales Manager',
    shortLabel: 'Sales Manager',
    scope: 'MG Road Branch',
    group: 'Sales',
    items: items([
      ['Dashboard', 'dashboard', 'LayoutDashboard'],
      ...group('Leads', 'Users', [
        ['Showroom Leads', 'showroom-leads', 'Users'],
        ['Lead Assignment', 'lead-assignment', 'UserRoundCheck'],
        ['Lost Leads', 'lost-leads', 'CircleOff'],
      ]),
      ...group('Activity', 'CalendarClock', [
        ['Follow-ups', 'follow-ups', 'CalendarClock'],
        ['Team Calls', 'team-calls', 'PhoneCall'],
        ...calling(['Live Calls', 'live-calls', 'Radio']),
        ['Appointments', 'appointments', 'CalendarDays'],
        ['Test Drives', 'test-drives', 'Route'],
      ]),
      ...group('Sales', 'BadgeIndianRupee', [
        ['Quotations', 'quotations', 'FileText'],
        ['Bookings', 'bookings', 'BadgeIndianRupee'],
        ['Approvals', 'approvals', 'BadgeCheck'],
      ]),
      ...group('Team', 'UsersRound', [
        ['Sales Teams', 'sales-teams', 'UsersRound'],
        ['Showroom Targets', 'showroom-targets', 'Goal'],
        ['Performance', 'performance', 'ChartNoAxesCombined'],
        ...calling(['Calling Cost', 'calling-cost', 'Coins']),
      ]),
      ['Escalations', 'escalations', 'TriangleAlert'],
      ['Reports', 'reports', 'FileChartColumn'],
      ['Users', 'users', 'UserCog', NAVIGATION_CAPABILITIES.MANAGE_DELEGATED_USERS],
    ]),
  },
  'gm-sales': {
    label: 'GM Sales Executive',
    shortLabel: 'GM Sales',
    scope: 'All branches',
    group: 'Sales',
    items: items([
      ['Dashboard', 'dashboard', 'LayoutDashboard'],
      ...group('Analytics', 'ChartNoAxesCombined', [
        ['Sales Analytics', 'sales-performance', 'ChartNoAxesCombined'],
        ['Lead Source Performance', 'lead-source-performance', 'Waypoints'],
        ...calling(['Calling Cost', 'calling-cost', 'Coins']),
      ]),
      ...group('Sales', 'BadgeIndianRupee', [
        ['Sales Leads', 'sales-leads', 'Users'],
        ['Bookings Overview', 'bookings-overview', 'BadgeIndianRupee'],
        ['Lost Leads', 'lost-leads', 'CircleOff'],
      ]),
      ...group('Management', 'Goal', [
        ['Targets', 'targets', 'Goal'],
        ['Approvals', 'approvals', 'BadgeCheck'],
        ['Escalations', 'escalations', 'TriangleAlert'],
      ]),
      ['Reports', 'reports', 'FileChartColumn'],
      ['Users', 'users', 'UserCog', NAVIGATION_CAPABILITIES.MANAGE_DELEGATED_USERS],
    ]),
  },
  'client-admin': {
    label: 'Client Admin',
    shortLabel: 'Client Admin',
    scope: 'Organization',
    group: 'Administration',
    items: items([
      ['Dashboard', 'dashboard', 'LayoutDashboard'],
      ['Branch Performance', 'branch-performance', 'ChartNoAxesCombined'],
      ['Customers', 'customers', 'ContactRound'],
      ['Approvals', 'approvals', 'BadgeCheck'],
      ...group('Organization', 'Building2', [
        ['Branches', 'branches', 'Building2'],
        ['Teams', 'teams', 'UsersRound'],
        ['Users', 'users', 'UserCog'],
        ['Roles & Permissions', 'roles-permissions', 'ShieldCheck'],
      ]),
      ...group('Sales Setup', 'SlidersHorizontal', [
        ['Lead & Assignment Settings', 'lead-assignment-settings', 'SlidersHorizontal'],
        ['Targets & Approval Rules', 'targets-approval-rules', 'Goal'],
        ['CRM Configuration', 'crm-configuration', 'Settings2'],
        ['Custom Fields', 'custom-fields', 'Rows3'],
        ['Vehicle Catalog', 'vehicle-catalog', 'CarFront'],
      ]),
      ...group('Competitors', 'GitCompareArrows', [
        ['Competitor Catalog', 'competitor-catalog', 'GitCompareArrows'],
        ['Competitor Compare', 'competitor-compare', 'GitCompareArrows'],
      ]),
      ...group('Platform', 'Cable', [
        ['Integrations', 'integrations', 'Cable'],
        ...calling(['Calling', 'calling', 'PhoneCall']),
        ['Modules & Access', 'modules-access', 'Blocks'],
        ['Credits & Usage', 'ai-usage', 'Coins'],
        ['Templates', 'templates', 'PanelsTopLeft'],
        ['Automation Rules', 'automation-rules', 'Workflow'],
      ]),
      ...group('Monitoring', 'Activity', [
        ['Security', 'security', 'LockKeyhole'],
        ['System Health', 'system-health', 'Activity'],
        ['Backup & Data Management', 'backup-data', 'ArchiveRestore'],
        ['Alerts & Notifications', 'alerts-notifications', 'BellRing'],
        ['Audit Logs', 'audit-logs', 'ScrollText'],
        ['Company & Compliance', 'company-compliance', 'Landmark'],
        ['Support & Maintenance', 'support-maintenance', 'LifeBuoy'],
      ]),
      ['Reports', 'reports', 'FileChartColumn'],
    ]),
  },
  // Every Client Admin page except support requests (product decision 2026-12-24). Pages that
  // change something every branch shares need an all-branches System Administrator.
  'system-administrator': {
    label: 'System Administrator',
    shortLabel: 'System Admin',
    scope: 'Selected branches',
    group: 'Administration',
    items: items([
      ['Dashboard', 'dashboard', 'LayoutDashboard'],
      ['Branch Performance', 'branch-performance', 'ChartNoAxesCombined'],
      ['Customers', 'customers', 'ContactRound'],
      ['Approvals', 'approvals', 'BadgeCheck'],
      ...group('Organization', 'Building2', [
        ['Branches', 'branches', 'Building2'],
        ['Teams', 'teams', 'UsersRound'],
        ['Users', 'users', 'UserCog'],
        ['Roles & Permissions', 'roles-permissions', 'ShieldCheck'],
      ]),
      ...group('Sales Setup', 'SlidersHorizontal', [
        ['Lead & Assignment Settings', 'lead-assignment-settings', 'SlidersHorizontal'],
        allBranches('Targets & Approval Rules', 'targets-approval-rules', 'Goal'),
        allBranches('CRM Configuration', 'crm-configuration', 'Settings2'),
        allBranches('Custom Fields', 'custom-fields', 'Rows3'),
        ['Vehicle Catalog', 'vehicle-catalog', 'CarFront'],
      ]),
      ...group('Competitors', 'GitCompareArrows', [
        allBranches('Competitor Catalog', 'competitor-catalog', 'GitCompareArrows'),
        allBranches('Competitor Compare', 'competitor-compare', 'GitCompareArrows'),
      ]),
      ...group('Platform', 'Cable', [
        ['Integrations', 'integrations', 'Cable'],
        ...calling(['Calling', 'calling', 'PhoneCall']),
        allBranches('Modules & Access', 'modules-access', 'Blocks'),
        allBranches('Credits & Usage', 'ai-usage', 'Coins'),
        ['Templates', 'templates', 'PanelsTopLeft'],
        ['Automation Rules', 'automation-rules', 'Workflow'],
      ]),
      ...group('Monitoring', 'Activity', [
        ['Security', 'security', 'LockKeyhole'],
        ['System Health', 'system-health', 'Activity'],
        ['Backup & Data Management', 'backup-data', 'ArchiveRestore'],
        ['Alerts & Notifications', 'alerts-notifications', 'BellRing'],
        ['Audit Logs', 'audit-logs', 'ScrollText'],
        allBranches('Company & Compliance', 'company-compliance', 'Landmark'),
      ]),
      ['Reports', 'reports', 'FileChartColumn'],
    ]),
  },
  'business-owner': {
    label: 'Business Owner',
    shortLabel: 'Business Owner',
    scope: 'Organization',
    group: 'Administration',
    items: items([
      ['Dashboard', 'dashboard', 'LayoutDashboard'],
      ...group('Sales', 'ChartNoAxesCombined', [
        ['Sales Overview', 'sales-overview', 'ChartNoAxesCombined'],
        ['Showroom Performance', 'showroom-performance', 'Building2'],
        ['Add-on Sales', 'add-on-sales', 'Blocks'],
        ['Marketing', 'marketing', 'Megaphone'],
        ['Competitor Compare', 'competitor-compare', 'GitCompareArrows'],
      ]),
      ...group('Money & Stock', 'BadgeIndianRupee', [
        ['Money', 'money', 'BadgeIndianRupee'],
        ['Stock', 'stock', 'Boxes'],
        ['Bookings & Delivery', 'bookings-delivery', 'CarFront'],
        ['Operations Overview', 'operations-overview', 'PanelsTopLeft'],
      ]),
      ...group('Customers & Team', 'UsersRound', [
        ['Customers', 'customer-happiness', 'ContactRound'],
        ['People', 'people', 'UsersRound'],
      ]),
      ...group('My Desk', 'ClipboardCheck', [
        ['Approvals', 'approvals', 'BadgeCheck'],
        ['Questions', 'questions', 'MessagesSquare'],
        ['Goals', 'goals', 'Goal'],
        ['My Alerts', 'my-alerts', 'BellRing'],
      ]),
      ['AI Business Summary', 'ai-business-summary', 'BrainCircuit'],
      ...group('Administration', 'UserCog', [
        ['Client Admins', 'client-admins', 'UserCog'],
        ['Company & Compliance', 'company-compliance', 'Landmark'],
        ['Credits & Usage', 'credits-usage', 'Coins'],
        ['Support & Maintenance', 'support-maintenance', 'LifeBuoy'],
        ['Security & Access', 'security-access', 'LockKeyhole'],
      ]),
      ['Reports', 'reports', 'FileChartColumn'],
    ]),
  },
  'super-admin': {
    label: 'Super Admin',
    shortLabel: 'Super Admin',
    scope: 'Platform',
    group: 'Platform',
    items: items([
      ['Dashboard', 'dashboard', 'LayoutDashboard'],
      ['My Alerts', 'my-alerts', 'BellRing'],
      ...group('Tenants', 'Building2', [
        ['Dealerships', 'dealerships', 'Building2'],
        ['Onboarding Reviews', 'onboarding-reviews', 'ClipboardCheck'],
        ['Business Owners', 'business-owners', 'UserRoundCheck'],
        ['Setup Progress', 'setup-progress', 'ListChecks'],
      ]),
      ...group('Commercial', 'Coins', [
        ['Payments', 'payments', 'BadgeIndianRupee'],
        ['Profit', 'profit', 'ChartNoAxesCombined'],
        ['Plans & Features', 'plans-features', 'PanelsTopLeft'],
        ['Modules & Entitlements', 'modules-entitlements', 'Blocks'],
        ['Credits & Usage', 'credits-usage', 'Coins'],
      ]),
      ...group('Operations', 'LifeBuoy', [
        ['Integrations & Providers', 'integrations-providers', 'Cable'],
        ...calling(['Calling', 'calling', 'PhoneCall']),
        ['Support Tickets', 'support-tickets', 'MessageCircleQuestion'],
        ['Support Sessions', 'support-sessions', 'LifeBuoy'],
        ['Announcements', 'announcements', 'Megaphone'],
        ['Vehicle Catalog', 'vehicle-catalog', 'CarFront'],
        ['Platform Health', 'platform-health', 'Activity'],
      ]),
      ...group('Governance', 'LockKeyhole', [
        ['Users & Access', 'users-access', 'UserCog'],
        ['Security', 'security', 'LockKeyhole'],
        ['Audit Logs', 'audit-logs', 'ScrollText'],
        ['Data Retention & Deletion', 'data-retention', 'ArchiveX'],
        ['Backups', 'backups', 'DatabaseBackup'],
        ['Platform Settings', 'platform-settings', 'Settings2'],
      ]),
      ['Reports', 'reports', 'FileChartColumn'],
    ]),
  },
  inventory: {
    label: 'Inventory Manager',
    shortLabel: 'Inventory',
    scope: 'MG Road Branch',
    group: 'Operations',
    items: items([
      ['Dashboard', 'dashboard', 'LayoutDashboard'],
      ['Vehicle Inventory', 'vehicle-inventory', 'CarFront'],
      ['Test-Drive Fleet', 'test-drive-fleet', 'Route'],
      ['Stock Allocation', 'stock-allocation', 'PackageCheck'],
      ['Stock Ageing', 'stock-ageing', 'History'],
      ['Stock Transfer', 'stock-transfer', 'ArrowLeftRight'],
      ['Accessories', 'accessories', 'Package'],
      ['Reports', 'reports', 'FileChartColumn'],
      ['My Performance', 'my-performance', 'ChartNoAxesCombined'],
      ['Activity Log', 'activity-log', 'ScrollText'],
    ]),
  },
  'inventory-executive': {
    label: 'Inventory Executive',
    shortLabel: 'Inventory Executive',
    scope: 'MG Road Branch',
    group: 'Operations',
    items: items([
      ['Dashboard', 'dashboard', 'LayoutDashboard'],
      ['Vehicle Inventory', 'vehicle-inventory', 'CarFront'],
      ['Test-Drive Fleet', 'test-drive-fleet', 'Route'],
      ['Stock Allocation', 'stock-allocation', 'PackageCheck'],
      ['Stock Ageing', 'stock-ageing', 'History'],
      ['Stock Transfer', 'stock-transfer', 'ArrowLeftRight'],
      ['Accessories', 'accessories', 'Package'],
      ['Reports', 'reports', 'FileChartColumn'],
      ['My Performance', 'my-performance', 'ChartNoAxesCombined'],
    ]),
  },
  // The Accessories desk (owner plan 2026-12-17, docs/accessories/README.md): both roles share
  // the sidebar; the Manager places orders, approves and edits the catalogue and settings.
  'accessories-manager': {
    label: 'Accessories Manager',
    shortLabel: 'Accessories',
    scope: 'MG Road Branch',
    group: 'Operations',
    items: items([
      ['Dashboard', 'dashboard', 'LayoutDashboard'],
      ['Fitting Jobs', 'fitting-jobs', 'Wrench'],
      ['Counter Sales', 'counter-sales', 'ShoppingBag'],
      ['Stock & Orders', 'stock', 'Boxes'],
      ['Catalogue', 'catalogue', 'Package'],
      ['Reports', 'reports', 'FileChartColumn'],
      ['My Performance', 'my-performance', 'ChartNoAxesCombined'],
    ]),
  },
  'accessories-executive': {
    label: 'Accessories Executive',
    shortLabel: 'Accessories Exec',
    scope: 'MG Road Branch',
    group: 'Operations',
    items: items([
      ['Dashboard', 'dashboard', 'LayoutDashboard'],
      ['Fitting Jobs', 'fitting-jobs', 'Wrench'],
      ['Counter Sales', 'counter-sales', 'ShoppingBag'],
      ['Stock & Orders', 'stock', 'Boxes'],
      ['Catalogue', 'catalogue', 'Package'],
      ['Reports', 'reports', 'FileChartColumn'],
      ['My Performance', 'my-performance', 'ChartNoAxesCombined'],
    ]),
  },
  finance: {
    label: 'Finance Manager',
    shortLabel: 'Finance',
    scope: 'MG Road Branch',
    group: 'Operations',
    items: items([
      ['Dashboard', 'dashboard', 'LayoutDashboard'],
      ['Finance Cases', 'finance-cases', 'Landmark'],
      ['Lenders', 'lenders', 'Building2'],
      ['Reports', 'reports', 'FileChartColumn'],
      ['My Performance', 'my-performance', 'ChartNoAxesCombined'],
      ['Activity Log', 'activity-log', 'ScrollText'],
    ]),
  },
  insurance: {
    label: 'Insurance Manager',
    shortLabel: 'Insurance',
    scope: 'MG Road Branch',
    group: 'Operations',
    items: items([
      ['Dashboard', 'dashboard', 'LayoutDashboard'],
      ['Insurance Cases', 'insurance-cases', 'ShieldCheck'],
      ['Insurers', 'insurers', 'Building2'],
      ['Renewals', 'renewals', 'CalendarClock'],
      ['Reports', 'reports', 'FileChartColumn'],
      ['My Performance', 'my-performance', 'ChartNoAxesCombined'],
    ]),
  },
  rto: {
    label: 'RTO Manager',
    shortLabel: 'RTO',
    scope: 'MG Road Branch',
    group: 'Operations',
    items: items([
      ['Dashboard', 'dashboard', 'LayoutDashboard'],
      ['RTO Cases', 'rto-cases', 'Stamp'],
      ['Plates & RC', 'plates-rc', 'IdCard'],
      ['RTO Offices', 'rto-offices', 'Building2'],
      ['Reports', 'reports', 'FileChartColumn'],
      ['My Performance', 'my-performance', 'ChartNoAxesCombined'],
    ]),
  },
  exchange: {
    label: 'Used Car / Exchange Manager',
    shortLabel: 'Exchange',
    scope: 'MG Road Branch',
    group: 'Operations',
    items: items([
      ['Dashboard', 'dashboard', 'LayoutDashboard'],
      ['Exchange Requests', 'exchange-requests', 'Repeat2'],
      ['Evaluations', 'evaluations', 'ClipboardCheck'],
      ['Accepted Exchanges', 'accepted-exchanges', 'CarFront'],
      ['Reports', 'reports', 'FileChartColumn'],
      ['My Performance', 'my-performance', 'ChartNoAxesCombined'],
    ]),
  },
  delivery: {
    label: 'Delivery Manager',
    shortLabel: 'Delivery',
    scope: 'MG Road Branch',
    group: 'Operations',
    items: items([
      ['Dashboard', 'dashboard', 'LayoutDashboard'],
      ['Deliveries', 'upcoming-deliveries', 'CalendarDays'],
      ['Planner', 'delivery-planner', 'CalendarRange'],
      ['Feedback', 'feedback', 'MessageSquareMore'],
      ['Reports', 'reports', 'FileChartColumn'],
      ['My Performance', 'my-performance', 'ChartNoAxesCombined'],
    ]),
  },
  'finance-executive': {
    label: 'Finance Executive',
    shortLabel: 'Finance Exec',
    scope: 'MG Road Branch',
    group: 'Operations',
    items: items([
      ['Dashboard', 'dashboard', 'LayoutDashboard'],
      ['Finance Cases', 'finance-cases', 'Landmark'],
      ['Lenders', 'lenders', 'Building2'],
      ['Reports', 'reports', 'FileChartColumn'],
      ['My Performance', 'my-performance', 'ChartNoAxesCombined'],
    ]),
  },
  'insurance-executive': {
    label: 'Insurance Executive',
    shortLabel: 'Insurance Exec',
    scope: 'MG Road Branch',
    group: 'Operations',
    items: items([
      ['Dashboard', 'dashboard', 'LayoutDashboard'],
      ['Insurance Cases', 'insurance-cases', 'ShieldCheck'],
      ['Insurers', 'insurers', 'Building2'],
      ['Renewals', 'renewals', 'CalendarClock'],
      ['Reports', 'reports', 'FileChartColumn'],
      ['My Performance', 'my-performance', 'ChartNoAxesCombined'],
    ]),
  },
  'rto-executive': {
    label: 'RTO Executive',
    shortLabel: 'RTO Exec',
    scope: 'MG Road Branch',
    group: 'Operations',
    items: items([
      ['Dashboard', 'dashboard', 'LayoutDashboard'],
      ['RTO Cases', 'rto-cases', 'Stamp'],
      ['Plates & RC', 'plates-rc', 'IdCard'],
      ['RTO Offices', 'rto-offices', 'Building2'],
      ['Reports', 'reports', 'FileChartColumn'],
      ['My Performance', 'my-performance', 'ChartNoAxesCombined'],
    ]),
  },
  'exchange-executive': {
    label: 'Used Car / Exchange Executive',
    shortLabel: 'Exchange Exec',
    scope: 'MG Road Branch',
    group: 'Operations',
    items: items([
      ['Dashboard', 'dashboard', 'LayoutDashboard'],
      ['Exchange Requests', 'exchange-requests', 'Repeat2'],
      ['Evaluations', 'evaluations', 'ClipboardCheck'],
      ['Accepted Exchanges', 'accepted-exchanges', 'CarFront'],
      ['Reports', 'reports', 'FileChartColumn'],
      ['My Performance', 'my-performance', 'ChartNoAxesCombined'],
    ]),
  },
  'delivery-executive': {
    label: 'Delivery Executive',
    shortLabel: 'Delivery Exec',
    scope: 'MG Road Branch',
    group: 'Operations',
    items: items([
      ['Dashboard', 'dashboard', 'LayoutDashboard'],
      ['Deliveries', 'upcoming-deliveries', 'CalendarDays'],
      ['Planner', 'delivery-planner', 'CalendarRange'],
      ['Feedback', 'feedback', 'MessageSquareMore'],
      ['Reports', 'reports', 'FileChartColumn'],
      ['My Performance', 'my-performance', 'ChartNoAxesCombined'],
    ]),
  },
  'customer-relationship-executive': {
    label: 'Customer Relationship Executive',
    shortLabel: 'CRE',
    scope: 'Selected branches',
    group: 'Operations',
    items: items([
      ['Dashboard', 'dashboard', 'LayoutDashboard'],
      ['Follow-up Calls', 'follow-ups', 'PhoneCall'],
      ['Customer Cases', 'customer-cases', 'MessagesSquare'],
      ['Feedback & Reviews', 'feedback', 'MessageSquareMore'],
      ['Reports', 'reports', 'FileChartColumn'],
      ['My Performance', 'my-performance', 'ChartNoAxesCombined'],
    ]),
  },
  'customer-care': {
    label: 'Customer Relationship Manager',
    shortLabel: 'Customer Care',
    scope: 'Selected branches',
    group: 'Operations',
    items: items([
      ['Dashboard', 'dashboard', 'LayoutDashboard'],
      ['Follow-up Calls', 'follow-ups', 'PhoneCall'],
      ['Customer Cases', 'customer-cases', 'MessagesSquare'],
      ['Feedback & Reviews', 'feedback', 'MessageSquareMore'],
      ['Reports', 'reports', 'FileChartColumn'],
      ['My Performance', 'my-performance', 'ChartNoAxesCombined'],
    ]),
  },
  'digital-marketing': {
    label: 'Digital Marketing Manager',
    shortLabel: 'Marketing',
    scope: 'Organization',
    group: 'Operations',
    items: items(marketingManagerItems),
  },
  'digital-marketing-executive': {
    label: 'Digital Marketing Executive',
    shortLabel: 'Marketing Exec',
    scope: 'Organization',
    group: 'Operations',
    items: items(marketingDeskItems),
  },
};

export const roleKeys = Object.keys(roleNavigation) as RoleKey[];

const leadListSlugs: Partial<Record<RoleKey, string>> = {
  telecaller: 'my-leads',
  'sales-consultant': 'my-leads',
  'team-manager': 'team-leads',
  'showroom-manager': 'showroom-leads',
  'gm-sales': 'sales-leads',
};

export function isRoleKey(value: string): value is RoleKey {
  return value in roleNavigation;
}

export function roleHasNavigationSlug(role: string, slug: string) {
  return isRoleKey(role) && roleNavigation[role].items.some((item) => item.slug === slug);
}

export function roleLeadListHref(role: string) {
  if (!isRoleKey(role)) return '/';
  const slug = leadListSlugs[role];
  return slug ? `/${role}/${slug}` : `/${role}/dashboard`;
}

export { EMPTY_NAVIGATION_ACCESS, filterNavigationItems, NAVIGATION_CAPABILITIES } from './access';
export type { NavigationAccess } from './access';
export type { NavigationCapability } from './types';
