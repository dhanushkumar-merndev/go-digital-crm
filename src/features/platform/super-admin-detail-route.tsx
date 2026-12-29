import { BusinessOwnerDetailWorkspace } from './business-owner-detail-workspace';
import { DealershipDetailWorkspace } from './dealership-detail-workspace';
import { OnboardingReviewDetailWorkspace } from './onboarding-review-detail-workspace';
import { PlatformAuditEventWorkspace } from './platform-audit-workspace';
import { RetentionDetailWorkspace } from './retention/retention-detail-workspace';
import { supportAreaForSlug } from './support/support-areas';
import { SupportSessionDetailWorkspace } from './support/support-session-detail-workspace';
import { SupportWorkspace } from './support/support-workspace';
import { TenantCreditDetailWorkspace } from './tenant-credit-detail-workspace';

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * The Super Admin's contextual detail pages: `/super-admin/<section>/<id>`. Each opens from
 * its list page; none is a sidebar entry. Returns null for anything unknown so the route
 * answers 404. Ids are checked here; the RPC behind each page checks access again.
 */
export function superAdminDetailRoute(section: string, id: string, rest: string[] = []) {
  // The parts of a dealership opened in an accepted support session, and one automation rule.
  if (rest.length) {
    const area = section === 'support-sessions' ? supportAreaForSlug(rest[0]) : null;
    const ruleId = rest[1];
    if (!area || !uuidPattern.test(id) || rest.length > 2) return null;
    if (ruleId && (area !== 'automation' || !uuidPattern.test(ruleId))) return null;
    return <SupportWorkspace requestId={id} area={area} ruleId={ruleId} />;
  }
  // Audit rows have numeric ids; everything else is a UUID.
  if (section === 'audit-logs') {
    return /^[1-9][0-9]{0,17}$/.test(id) ? (
      <PlatformAuditEventWorkspace eventId={Number(id)} />
    ) : null;
  }
  if (!uuidPattern.test(id)) return null;
  switch (section) {
    case 'dealerships':
      return <DealershipDetailWorkspace organizationId={id} />;
    case 'business-owners':
      return <BusinessOwnerDetailWorkspace userId={id} />;
    case 'onboarding-reviews':
      return <OnboardingReviewDetailWorkspace submissionId={id} />;
    case 'credits-usage':
      return <TenantCreditDetailWorkspace organizationId={id} />;
    case 'data-retention':
      return <RetentionDetailWorkspace requestId={id} />;
    case 'support-sessions':
      return <SupportSessionDetailWorkspace requestId={id} />;
    default:
      return null;
  }
}
