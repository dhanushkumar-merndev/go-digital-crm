import type { PageSpec } from '@/lib/domain';
import { AdsWorkspace } from './ads-workspace';
import { AiStudio } from './ai-studio';
import { AssetLibraryWorkspace } from './asset-library-workspace';
import { BulkCampaignWorkspace } from './bulk-campaign-workspace';
import { ContentPlanner } from './content-planner';
import { LeadAnalytics } from './lead-analytics';
import { LeadSourcesPage } from './lead-sources-page';
import { MarketingApprovals } from './marketing-approvals';
import { MarketingAutomationWorkspace } from './marketing-automation-workspace';
import { MarketingDeskDashboard } from './marketing-desk-dashboard';
import { MarketingPerformance } from './marketing-performance';
import { MarketingRulesWorkspace } from './marketing-rules-workspace';
import { MarketingSettingsPage } from './marketing-settings';
import { ReviewResults } from './review-results';

// The Digital Marketing desk (docs/digital-marketing/README.md) for the Digital Marketing Manager
// (`digital-marketing`) and the Digital Marketing Executive (`digital-marketing-executive`). Each
// sidebar page maps to one component here; Reports is the report workspace.

export const marketingDeskSlugs = [
  'dashboard',
  'lead-analytics',
  'ads',
  'lead-sources',
  'content-planner',
  'approvals',
  'ai-studio',
  'asset-library',
  'bulk-campaigns',
  'drip-campaigns',
  'automations',
  'reviews',
  'my-performance',
  'settings',
];

const descriptions: Record<string, string> = {
  dashboard:
    'Today’s leads, what the ads cost, what waits for approval and sources that went quiet.',
  'lead-analytics':
    'Leads from every source by day, how good they are, which showroom and car, how fast they are answered.',
  ads: 'Meta and Google campaigns: spend, clicks, the CRM leads and bookings they brought, cost per lead.',
  'content-planner':
    'Every post, bulk send and festival on one calendar. Write once for several platforms; drag to move.',
  approvals: 'Posts and sends waiting for the Digital Marketing Manager, and what was decided.',
  'ai-studio':
    'Posters, captions with hashtags for each platform, and a week of post ideas. Uses Credits.',
  'my-performance': 'Posts published, engagement, sends, approvals and AI use.',
  'lead-sources':
    'Where leads come from: each connection and portal inbox, and how their form fields map to the CRM.',
  'asset-library': 'Pictures and videos ready for posts and campaigns.',
  'bulk-campaigns':
    'One WhatsApp, email or SMS to many leads, now or at a set time. HOT leads go first; DORMANT never.',
  'drip-campaigns': 'Messages that go out one after another to a lead over days.',
  automations: 'Rules that send a message or create work when something happens to a lead.',
  reviews:
    'What customers rated and who went on to Google, by showroom and month. Requests are sent by Customer Relationship and Sales.',
  settings: 'Quiet-source alerts, approval reminders, your own dates and the AI image guidance.',
  reports: 'Download marketing reports as a file.',
};

export function MarketingDesk({
  spec,
  role,
  slug,
}: {
  spec: PageSpec;
  role: string;
  slug: string;
}) {
  const isLead = role === 'digital-marketing';
  const description =
    slug === 'dashboard' && !isLead
      ? 'Your drafts, what waits for the Manager, what was sent back, and what goes out this week.'
      : descriptions[slug];
  const page = { ...spec, description: description ?? spec.description };
  if (slug === 'dashboard') return <MarketingDeskDashboard spec={page} role={role} />;
  if (slug === 'lead-analytics') return <LeadAnalytics spec={page} />;
  if (slug === 'ads') return <AdsWorkspace spec={page} />;
  if (slug === 'lead-sources') return <LeadSourcesPage spec={page} role={role} />;
  if (slug === 'content-planner') return <ContentPlanner spec={page} role={role} />;
  if (slug === 'approvals') return <MarketingApprovals spec={page} role={role} />;
  if (slug === 'ai-studio') return <AiStudio spec={page} isLead={isLead} />;
  if (slug === 'asset-library') return <AssetLibraryWorkspace spec={page} />;
  if (slug === 'bulk-campaigns') return <BulkCampaignWorkspace spec={page} />;
  if (slug === 'drip-campaigns')
    return <MarketingAutomationWorkspace spec={page} initialTab="DRIP" />;
  if (slug === 'reviews') return <ReviewResults spec={page} />;
  if (slug === 'settings')
    return isLead ? <MarketingSettingsPage spec={page} /> : <MarketingPerformance spec={page} />;
  if (slug === 'automations') return <MarketingRulesWorkspace spec={page} />;
  return <MarketingPerformance spec={page} />;
}
