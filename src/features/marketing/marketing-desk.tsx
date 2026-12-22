import type { PageSpec } from '@/lib/domain';
import { AdsWorkspace } from './ads-workspace';
import { AiStudio } from './ai-studio';
import { AssetLibraryWorkspace } from './asset-library-workspace';
import { BulkCampaignWorkspace } from './bulk-campaign-workspace';
import { CommentsWorkspace } from './comments-workspace';
import { ContentPlanner } from './content-planner';
import { LeadAnalytics } from './lead-analytics';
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
  'content-planner',
  'approvals',
  'comments',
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
  dashboard: 'Today’s leads, what the ads cost, what waits for you and what goes out this week.',
  'lead-analytics':
    'Where leads come from, how many turn into bookings, and how fast they are answered.',
  ads: 'Meta and Google campaigns: spend, clicks, and the CRM leads and bookings they brought.',
  'content-planner': 'Every post, bulk send and festival on one calendar. Drag a post to move it.',
  approvals: 'Posts and sends waiting for the Digital Marketing Manager, and what was decided.',
  comments:
    'What people say on Facebook, Instagram, YouTube and Google. AI answers the happy ones; you answer the rest.',
  'ai-studio': 'Pictures, captions and a week of post ideas, made with AI. Uses Credits.',
  'my-performance': 'Posts published, engagement, sends, approvals and AI use.',
  'asset-library': 'Pictures and videos for posts and campaigns.',
  'bulk-campaigns':
    'One WhatsApp, email or SMS to many leads. Hot leads go first; Do not contact leads never get it.',
  'drip-campaigns': 'A few messages that go out to a lead one after another over days.',
  automations: 'When something happens to a lead, start a drip or alert the lead’s owner.',
  reviews:
    'Customer ratings and Google reviews by showroom. Customer Relationship and Sales ask for them.',
  settings:
    'Alerts, how comments are answered, keyword messages, your own dates and the AI picture guidance.',
  reports: 'Marketing reports as a file, built in the background and kept for 30 days.',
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
  if (slug === 'lead-analytics') return <LeadAnalytics spec={page} isLead={isLead} />;
  if (slug === 'ads') return <AdsWorkspace spec={page} />;
  if (slug === 'content-planner') return <ContentPlanner spec={page} role={role} />;
  if (slug === 'approvals') return <MarketingApprovals spec={page} role={role} />;
  if (slug === 'comments') return <CommentsWorkspace spec={page} role={role} />;
  if (slug === 'ai-studio') return <AiStudio spec={page} isLead={isLead} />;
  if (slug === 'asset-library') return <AssetLibraryWorkspace spec={page} isLead={isLead} />;
  if (slug === 'bulk-campaigns') return <BulkCampaignWorkspace spec={page} />;
  if (slug === 'drip-campaigns')
    return <MarketingAutomationWorkspace spec={page} initialTab="DRIP" />;
  if (slug === 'reviews') return <ReviewResults spec={page} />;
  if (slug === 'settings')
    return isLead ? <MarketingSettingsPage spec={page} /> : <MarketingPerformance spec={page} />;
  if (slug === 'automations') return <MarketingRulesWorkspace spec={page} />;
  return <MarketingPerformance spec={page} />;
}
